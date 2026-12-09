import { FlashList } from '@shopify/flash-list';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import ReanimatedSwipeable from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, { FadeInDown, LinearTransition } from 'react-native-reanimated';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  ActivityIndicator,
  Pressable,
  RefreshControl,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { conversationApi, getApiErrorMessage, type Conversation } from '../api/client';
import {
  getLocalConversations,
  notifyLocalChanges,
  queueConversationMutation,
  saveConversation,
  subscribeLocalChanges,
  undoConversationMutation,
} from '../data/localDatabase';
import { wakeSync } from '../data/syncService';
import { useAuthStore } from '../store/auth';
import { useSyncStore } from '../store/sync';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { AppIcon } from './AppIcon';
import { Avatar } from './Avatar';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Header } from './Header';
import { Toast } from './Toast';
import i18n from '../i18n';
import { formatConversationActivity } from '../lib/dateTime';
import { useDateTimeRefresh } from '../lib/useDateTimeRefresh';

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

function activityLabel(value: string): string {
  return formatConversationActivity(value, i18n.resolvedLanguage ?? i18n.language, {
    yesterday: i18n.t('common:time.yesterday'),
  });
}

export function ArchivedConversationsScreen() {
  useDateTimeRefresh();
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const accessToken = useAuthStore((state) => state.accessToken);
  const isOnline = useSyncStore((state) => state.isOnline);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [toast, setToast] = useState<{ message: string; undo?: () => void }>();
  const [deleteConfirmation, setDeleteConfirmation] = useState<{
    title: string;
    description: string;
    onConfirm: () => void;
  }>();
  const [muteOptions, setMuteOptions] = useState<{
    title: string;
    onChoose: (duration: '8h' | '1w' | 'always') => void;
  }>();
  const toastTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRequestId = useRef(0);

  const showToast = (message: string, undo?: () => void) => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
    setToast({ message, undo });
    toastTimeout.current = setTimeout(() => setToast(undefined), 5000);
  };

  useEffect(() => () => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
  }, []);

  const refreshLocalList = useCallback(async () => {
    setConversations(await getLocalConversations('archived'));
  }, []);

  useEffect(() => {
    let active = true;
    const update = () => {
      void getLocalConversations('archived').then((items) => {
        if (active) setConversations(items);
      }).catch((error: unknown) => {
        if (active) {
          console.error('Impossible de lire les discussions archivées locales.', error);
          setErrorMessage('Impossible de lire les discussions archivées sur cet appareil.');
        }
      });
    };
    update();
    const unsubscribe = subscribeLocalChanges(update);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const loadPage = useCallback(async (refresh: boolean) => {
    if (!accessToken || isOnline === false) {
      await refreshLocalList();
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    const requestId = ++listRequestId.current;
    if (refresh) setIsRefreshing(true);
    else setIsLoading(true);
    setErrorMessage('');
    try {
      const page = await conversationApi.listPage(
        accessToken,
        undefined,
        100,
        '',
        'archived',
      );
      if (requestId !== listRequestId.current) return;
      await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
      setNextCursor(page.nextCursor);
      notifyLocalChanges();
      await refreshLocalList();
    } catch (error) {
      if (requestId === listRequestId.current) {
        setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les discussions archivées.'));
      }
    } finally {
      if (requestId === listRequestId.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [accessToken, isOnline, refreshLocalList]);

  useEffect(() => {
    void loadPage(false);
  }, [loadPage]);

  const loadMore = async () => {
    if (!accessToken || !nextCursor || isLoadingMore || isOnline === false) return;
    const requestId = listRequestId.current;
    setIsLoadingMore(true);
    try {
      const page = await conversationApi.listPage(accessToken, nextCursor, 100, '', 'archived');
      if (requestId !== listRequestId.current) return;
      await Promise.all(page.conversations.map((conversation) => saveConversation(conversation, false)));
      setNextCursor(page.nextCursor);
      notifyLocalChanges();
      await refreshLocalList();
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de charger plus de discussions archivées.'));
    } finally {
      if (requestId === listRequestId.current) setIsLoadingMore(false);
    }
  };

  const unarchive = (conversation: Conversation) => {
    void queueConversationMutation(conversation.id, 'state', { archived: false })
      .then(() => {
        wakeSync();
        void Haptics.selectionAsync().catch((error: unknown) => {
          console.warn('Retour haptique indisponible.', error);
        });
        showToast('Discussion désarchivée.', () => {
            void queueConversationMutation(conversation.id, 'state', { archived: true })
              .then(() => wakeSync())
              .catch((error: unknown) => showToast(
                getApiErrorMessage(error, 'Impossible d’annuler le désarchivage.'),
              ));
          });
      })
      .catch((error: unknown) => showToast(
        getApiErrorMessage(error, 'Impossible de désarchiver cette discussion.'),
      ));
  };

  const setMute = (conversation: Conversation, duration: '8h' | '1w' | 'always' | 'off') => {
    const now = Math.floor(Date.now() / 1000);
    const mutedUntil = duration === 'off'
      ? null
      : duration === 'always'
        ? 0
        : now + (duration === '8h' ? 8 * 60 * 60 : 7 * 24 * 60 * 60);
    const previousMutedUntil = conversation.isMuted ? conversation.mutedUntil ?? 0 : null;
    void queueConversationMutation(conversation.id, 'state', { muted_until: mutedUntil })
      .then(() => {
        wakeSync();
        void Haptics.selectionAsync().catch((error: unknown) => {
          console.warn('Retour haptique indisponible.', error);
        });
        showToast(
          duration === 'off' ? 'Son réactivé.' : 'Discussion mise en sourdine.',
          () => {
            void queueConversationMutation(conversation.id, 'state', {
              muted_until: previousMutedUntil,
            }).then(() => wakeSync()).catch((error: unknown) => {
              showToast(getApiErrorMessage(error, 'Impossible d’annuler la sourdine.'));
            });
          },
        );
      })
      .catch((error: unknown) => showToast(
        getApiErrorMessage(error, 'Impossible de modifier la sourdine.'),
      ));
  };

  const deleteConversation = (conversation: Conversation) => {
    setDeleteConfirmation({
      title: 'Supprimer cette discussion ?',
      description: 'L’historique sera effacé chez toi uniquement. Tu pourras toujours écrire à cette personne.',
      onConfirm: () => {
        void queueConversationMutation(conversation.id, 'delete')
          .then((mutation) => {
            wakeSync();
            void Haptics.selectionAsync().catch((error: unknown) => {
              console.warn('Retour haptique indisponible.', error);
            });
            showToast('Discussion supprimée.', () => {
              void undoConversationMutation(mutation).then((undone) => {
                showToast(undone
                  ? 'Suppression annulée.'
                  : 'La suppression a déjà été synchronisée et ne peut plus être annulée.');
              }).catch((error: unknown) => showToast(
                getApiErrorMessage(error, 'Impossible d’annuler la suppression.'),
              ));
            });
          })
          .catch((error: unknown) => showToast(
            getApiErrorMessage(error, 'Impossible de supprimer cette discussion.'),
          ));
      },
    });
  };

  const openActions = (conversation: Conversation) => {
    Alert.alert(`Actions · ${conversation.title}`, undefined, [
      {
        text: conversation.isMuted ? 'Réactiver le son' : 'Mettre en sourdine',
        onPress: () => {
          if (conversation.isMuted) {
            setMute(conversation, 'off');
            return;
          }
          setMuteOptions({
            title: `Mettre en sourdine · ${conversation.title}`,
            onChoose: (duration) => setMute(conversation, duration),
          });
        },
      },
      { text: 'Désarchiver', onPress: () => unarchive(conversation) },
      { text: 'Supprimer', style: 'destructive', onPress: () => deleteConversation(conversation) },
      { text: 'Annuler', style: 'cancel' },
    ]);
  };

  const renderConversation = ({ item }: { item: Conversation }) => {
    const lastActivity = item.lastMessageAt ?? item.updatedAt;
    const preview = item.lastMessage || (item.type === 'group' ? `${item.memberCount} membres` : 'Commencez la conversation');
    const row = (
      <Animated.View entering={FadeInDown.duration(180)} layout={LinearTransition.springify().damping(20)}>
        <View style={{
          minHeight: 74,
          flexDirection: 'row',
          alignItems: 'center',
          backgroundColor: colors.surface,
          borderBottomWidth: 0.5,
          borderBottomColor: colors.border,
        }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.title}, discussion archivée${item.unreadCount ? `, ${item.unreadCount} messages non lus` : ''}`}
            accessibilityHint="Ouvre cette discussion."
            onPress={() => router.push({ pathname: '/(app)/conversation/[id]', params: { id: item.id } })}
            style={({ pressed }) => ({
              flex: 1,
              minHeight: 74,
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.md,
              paddingLeft: spacing.lg,
              paddingRight: spacing.sm,
              backgroundColor: pressed ? colors.raised : colors.surface,
            })}
          >
            <Avatar
              name={item.title}
              initials={initials(item.title)}
              size={52}
              source={item.avatarUrl ? { uri: item.avatarUrl } : undefined}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text numberOfLines={1} style={{
                color: colors.text,
                fontFamily: 'Inter_700Bold',
                fontSize: typography.body,
              }}>
                {item.title}
              </Text>
              <Text numberOfLines={1} style={{
                color: item.unreadCount ? colors.text : colors.mutedText,
                fontFamily: item.unreadCount ? 'Inter_500Medium' : 'Inter_400Regular',
                fontSize: typography.secondary,
              }}>
                {preview}
              </Text>
            </View>
            <View style={{ alignItems: 'flex-end', justifyContent: 'center', gap: 5 }}>
              <Text style={{ color: item.unreadCount ? colors.primary : colors.mutedText, fontSize: typography.caption }}>
                {activityLabel(lastActivity)}
              </Text>
              <View style={{ minHeight: 18, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                {item.isMuted ? <AppIcon name="mute" size={14} color={colors.mutedText} accessibilityLabel="Discussion en sourdine" /> : null}
                {item.isPinned ? <AppIcon name="pin" size={14} color={colors.primary} accessibilityLabel="Discussion épinglée" /> : null}
                {item.unreadCount ? (
                  <View accessibilityLabel={`${item.unreadCount} messages non lus`} style={{
                    minWidth: 19,
                    height: 19,
                    paddingHorizontal: 5,
                    borderRadius: radii.pill,
                    backgroundColor: item.isMuted ? colors.mutedText : colors.primary,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                    <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_700Bold', fontSize: 10 }}>
                      {item.unreadCount > 99 ? '99+' : item.unreadCount}
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Actions pour ${item.title}`}
            onPress={() => openActions(item)}
            style={{ width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
          >
            <AppIcon name="more" size={20} color={colors.mutedText} />
          </Pressable>
        </View>
      </Animated.View>
    );
    return (
      <ReanimatedSwipeable
        friction={2}
        rightThreshold={52}
        overshootRight={false}
        renderRightActions={() => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Désarchiver ${item.title}`}
            onPress={() => unarchive(item)}
            style={{
              minWidth: 110,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: colors.primary,
            }}
          >
            <AppIcon name="archive" size={20} color="#FFFFFF" />
            <Text style={{ color: '#FFFFFF', fontSize: typography.caption, fontFamily: 'Inter_600SemiBold' }}>
              Désarchiver
            </Text>
          </Pressable>
        )}
      >
        {row}
      </ReanimatedSwipeable>
    );
  };

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: colors.background }}>
      <Header title="Archivées" onBack={() => router.back()} />
      {errorMessage ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${errorMessage}. Réessayer`}
          onPress={() => void loadPage(true)}
          style={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, backgroundColor: colors.accentSoft }}
        >
          <Text style={{ color: colors.text, fontSize: typography.secondary }}>{errorMessage} · Réessayer</Text>
        </Pressable>
      ) : null}
      {isLoading && conversations.length === 0 ? (
        <View accessibilityRole="progressbar" style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md }}>
          <ActivityIndicator color={colors.primary} />
          <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Chargement des archives…</Text>
        </View>
      ) : (
        <FlashList<Conversation>
          data={conversations}
          extraData={conversations}
          keyExtractor={(item) => item.id}
          renderItem={renderConversation}
          onEndReached={() => void loadMore()}
          onEndReachedThreshold={0.4}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={() => void loadPage(true)}
              tintColor={colors.primary}
            />
          }
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, spacing.lg) }}
          ListEmptyComponent={!isLoading ? (
            <View style={{ flex: 1, justifyContent: 'center', paddingTop: spacing.xxl }}>
              <EmptyState title="Aucune discussion archivée" description="Les discussions que tu archives apparaîtront ici." icon="archive" />
            </View>
          ) : null}
          ListFooterComponent={isLoadingMore ? (
            <View style={{ padding: spacing.md, alignItems: 'center' }}>
              <ActivityIndicator color={colors.primary} />
            </View>
          ) : null}
        />
      )}
      <Toast
        message={toast?.message ?? ''}
        visible={Boolean(toast)}
        tone={toast?.undo ? 'success' : 'info'}
        actionLabel={toast?.undo ? 'Annuler' : undefined}
        onAction={toast?.undo}
      />
      <BottomSheet
        visible={Boolean(deleteConfirmation)}
        title={deleteConfirmation?.title ?? ''}
        onClose={() => setDeleteConfirmation(undefined)}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {deleteConfirmation?.description}
        </Text>
        <Button
          label="Supprimer"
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
    </View>
  );
}
