import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { adminApi, getApiErrorMessage } from '../api/client';
import { useAuthStore } from '../store/auth';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { Avatar } from './Avatar';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { Header } from './Header';
import { Username } from './Username';
import { Toast } from './Toast';

type AdminUser = Awaited<ReturnType<typeof adminApi.searchUsers>>[number];
type AdminStory = Awaited<ReturnType<typeof adminApi.getAllStories>>[number];
type AdminGroup = Awaited<ReturnType<typeof adminApi.searchGroups>>[number];

function confirmAction(title: string, message: string): Promise<boolean> {
  if (Platform.OS === 'web') {
    return Promise.resolve(typeof window !== 'undefined' && window.confirm(`${title}\n\n${message}`));
  }
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: 'Annuler', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Confirmer', style: 'destructive', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) });
  });
}

export function AdministrationScreen() {
  const { t } = useTranslation('admin');
  const { colors } = useTheme();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [stories, setStories] = useState<AdminStory[]>([]);
  const [loadingStories, setLoadingStories] = useState(false);
  const [groupQuery, setGroupQuery] = useState('');
  const [groups, setGroups] = useState<AdminGroup[]>([]);
  const [deleteGroup, setDeleteGroup] = useState<AdminGroup | null>(null);
  const [groupTitleConfirmation, setGroupTitleConfirmation] = useState('');
  const [groupDeleteReason, setGroupDeleteReason] = useState('');
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [directMessage, setDirectMessage] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [confirmUsername, setConfirmUsername] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [announcementCount, setAnnouncementCount] = useState<number | null>(null);
  const [announcementConfirmed, setAnnouncementConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  useEffect(() => {
    if (user?.role !== 'admin') router.replace('/(app)/(tabs)');
  }, [router, user?.role]);

  useEffect(() => {
    if (!accessToken || query.trim().length < 2) {
      setUsers([]);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      void adminApi.searchUsers(query, accessToken).then((result) => {
        if (active) setUsers(result);
      }).catch((cause: unknown) => {
        if (active) setError(getApiErrorMessage(cause, t('errors.search')));
      }).finally(() => {
        if (active) setSearching(false);
      });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [accessToken, query, t]);

  const loadStories = async () => {
    if (!accessToken) return;
    setLoadingStories(true);
    setError('');
    try {
      setStories(await adminApi.getAllStories(accessToken));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.stories')));
    } finally {
      setLoadingStories(false);
    }
  };

  useEffect(() => {
    if (!accessToken || groupQuery.trim().length < 2) {
      setGroups([]);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void adminApi.searchGroups(groupQuery, accessToken).then((result) => {
        if (active) setGroups(result);
      }).catch((cause: unknown) => {
        if (active) setError(getApiErrorMessage(cause, t('errors.action')));
      });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [accessToken, groupQuery, t]);

  const toggleVerification = async (target: AdminUser) => {
    if (!accessToken) return;
    const action = target.isVerified ? t('removeBadge') : t('grantBadge');
    if (!await confirmAction(action, t('confirmAction'))) return;
    setBusy(true);
    setError('');
    try {
      await adminApi.setVerified(target.id, !target.isVerified, accessToken);
      setUsers((current) => current.map((item) => item.id === target.id
        ? { ...item, isVerified: !target.isVerified }
        : item));
      setToast(t('success.updated'));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const removeStory = async (story: AdminStory) => {
    if (!accessToken || !await confirmAction(t('deleteStory'), t('confirmAction'))) return;
    setBusy(true);
    setError('');
    try {
      await adminApi.deleteStory(story.id, accessToken);
      setStories((current) => current.filter((item) => item.id !== story.id));
      setToast(t('success.deleted'));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const submitDeleteGroup = async () => {
    if (!accessToken || !deleteGroup) return;
    if (groupTitleConfirmation !== deleteGroup.title || groupDeleteReason.trim().length < 5) {
      setError(t('errors.action'));
      return;
    }
    if (!await confirmAction(t('deleteGroup'), deleteGroup.title)) return;
    setBusy(true);
    setError('');
    try {
      await adminApi.deleteGroup(deleteGroup.id, groupTitleConfirmation, groupDeleteReason, accessToken);
      setGroups((current) => current.filter((item) => item.id !== deleteGroup.id));
      setDeleteGroup(null);
      setGroupTitleConfirmation('');
      setGroupDeleteReason('');
      setToast(t('success.deleted'));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const submitDeleteUser = async () => {
    if (!accessToken || !deleteTarget) return;
    if (confirmUsername !== deleteTarget.username || deleteReason.trim().length < 5) {
      setError(t('errors.action'));
      return;
    }
    if (!await confirmAction(t('deleteUser'), deleteTarget.username)) return;
    setBusy(true);
    setError('');
    try {
      await adminApi.deactivateUser(deleteTarget.id, confirmUsername, deleteReason, accessToken);
      setUsers((current) => current.filter((item) => item.id !== deleteTarget.id));
      setDeleteTarget(null);
      setConfirmUsername('');
      setDeleteReason('');
      setToast(t('success.deleted'));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const submitDirectMessage = async () => {
    if (!accessToken || !selectedUser || !directMessage.trim()) return;
    setBusy(true);
    setError('');
    try {
      await adminApi.sendDirect(selectedUser.id, directMessage, accessToken);
      setSelectedUser(null);
      setDirectMessage('');
      setToast(t('success.updated'));
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const previewAnnouncement = async () => {
    if (!accessToken || !announcement.trim()) return;
    setBusy(true);
    setError('');
    try {
      const preview = await adminApi.previewAnnouncement(accessToken);
      setAnnouncementCount(preview.recipientCount);
      setAnnouncementConfirmed(false);
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const submitAnnouncement = async () => {
    if (!accessToken || !announcementConfirmed || !announcement.trim()) return;
    setBusy(true);
    setError('');
    try {
      const result = await adminApi.sendAnnouncement(announcement, accessToken);
      setToast(t('announcementCount', { count: result.sent }));
      setAnnouncementCount(null);
      setAnnouncement('');
      setAnnouncementConfirmed(false);
    } catch (cause) {
      setError(getApiErrorMessage(cause, t('errors.action')));
    } finally {
      setBusy(false);
    }
  };

  const fieldStyle = {
    minHeight: 46,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    color: colors.text,
  } as const;

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header title={t('title')} onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ width: '100%', maxWidth: 720, alignSelf: 'center', padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.md }}>
        <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{t('badges')}</Text>
        <TextInput
          accessibilityLabel={t('searchUsers')}
          value={query}
          onChangeText={setQuery}
          placeholder={t('searchHint')}
          placeholderTextColor={colors.mutedText}
          style={fieldStyle}
          autoCapitalize="none"
        />
        {searching ? <ActivityIndicator color={colors.primary} /> : null}
        {users.map((target) => (
          <View key={target.id} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, borderRadius: radii.md, backgroundColor: colors.surface }}>
            <Avatar name={target.displayName} initials={target.displayName.slice(0, 1)} size={40} source={target.avatarUrl ? { uri: target.avatarUrl } : undefined} />
            <Username name={target.displayName} isVerified={target.isVerified} style={{ flex: 1 }} textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }} />
            <Pressable accessibilityRole="button" disabled={busy || target.username === 'mboa.messenger'} onPress={() => void toggleVerification(target)} style={{ padding: spacing.xs }}>
              <Text style={{ color: colors.primary, fontSize: typography.caption }}>{target.isVerified ? t('removeBadge') : t('grantBadge')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={busy || target.username === 'mboa.messenger'} onPress={() => setSelectedUser(target)} style={{ padding: spacing.xs }}>
              <Text style={{ color: colors.primary, fontSize: typography.caption }}>{t('message')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={busy || target.username === 'mboa.messenger'} onPress={() => setDeleteTarget(target)} style={{ padding: spacing.xs }}>
              <Text style={{ color: colors.danger, fontSize: typography.caption }}>{t('deleteUser')}</Text>
            </Pressable>
          </View>
        ))}

        <View style={{ marginTop: spacing.md, gap: spacing.sm }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{t('stories')}</Text>
          <Button label={t('loadStories')} loading={loadingStories} onPress={() => void loadStories()} />
          {stories.map((story) => (
            <View key={story.id} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, borderRadius: radii.md, backgroundColor: colors.surface }}>
              <Avatar name={story.displayName} initials={story.displayName.slice(0, 1)} size={38} source={story.avatarUrl ? { uri: story.avatarUrl } : undefined} />
              <Username name={story.displayName} isVerified={story.isVerified} style={{ flex: 1 }} textStyle={{ color: colors.text }} />
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => void removeStory(story)}>
                <Text style={{ color: colors.danger, fontSize: typography.caption }}>{t('deleteStory')}</Text>
              </Pressable>
            </View>
          ))}
        </View>

        <View style={{ marginTop: spacing.md, gap: spacing.sm }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{t('groups')}</Text>
          <TextInput value={groupQuery} onChangeText={setGroupQuery} placeholder={t('searchGroups')} placeholderTextColor={colors.mutedText} style={fieldStyle} />
          {groups.map((group) => (
            <View key={group.id} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, borderRadius: radii.md, backgroundColor: colors.surface }}>
              <Text style={{ flex: 1, color: colors.text }}>{group.title} · {group.memberCount}</Text>
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => setDeleteGroup(group)}>
                <Text style={{ color: colors.danger, fontSize: typography.caption }}>{t('deleteGroup')}</Text>
              </Pressable>
            </View>
          ))}
        </View>

        <View style={{ marginTop: spacing.md, gap: spacing.sm }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{t('announcement')}</Text>
          <TextInput
            accessibilityLabel={t('announcementPlaceholder')}
            value={announcement}
            onChangeText={setAnnouncement}
            placeholder={t('announcementPlaceholder')}
            placeholderTextColor={colors.mutedText}
            multiline
            maxLength={1000}
            style={[fieldStyle, { minHeight: 100, paddingTop: spacing.md, textAlignVertical: 'top' }]}
          />
          <Button label={t('announcementPreview')} variant="outline" loading={busy} onPress={() => void previewAnnouncement()} />
        </View>
        {error ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{error}</Text> : null}
      </ScrollView>

      <BottomSheet visible={Boolean(deleteTarget)} title={t('deleteUser')} onClose={() => setDeleteTarget(null)}>
        {deleteTarget ? <Text style={{ color: colors.mutedText }}>{t('confirmUsername')}: @{deleteTarget.username}</Text> : null}
        <TextInput value={confirmUsername} onChangeText={setConfirmUsername} placeholder={t('confirmUsername')} placeholderTextColor={colors.mutedText} autoCapitalize="none" style={fieldStyle} />
        <TextInput value={deleteReason} onChangeText={setDeleteReason} placeholder={t('deleteReason')} placeholderTextColor={colors.mutedText} maxLength={500} style={fieldStyle} />
        <Button label={t('submitDelete')} variant="danger" loading={busy} onPress={() => void submitDeleteUser()} />
      </BottomSheet>
      <BottomSheet visible={Boolean(selectedUser)} title={t('message')} onClose={() => setSelectedUser(null)}>
        {selectedUser ? <Username name={selectedUser.displayName} isVerified={selectedUser.isVerified} textStyle={{ color: colors.text }} /> : null}
        <TextInput value={directMessage} onChangeText={setDirectMessage} placeholder={t('message')} placeholderTextColor={colors.mutedText} maxLength={4000} multiline style={[fieldStyle, { minHeight: 90, textAlignVertical: 'top' }]} />
        <Button label={t('message')} loading={busy} disabled={!directMessage.trim()} onPress={() => void submitDirectMessage()} />
      </BottomSheet>
      <BottomSheet visible={Boolean(deleteGroup)} title={t('deleteGroup')} onClose={() => setDeleteGroup(null)}>
        {deleteGroup ? <Text style={{ color: colors.mutedText }}>{deleteGroup.title}</Text> : null}
        <TextInput value={groupTitleConfirmation} onChangeText={setGroupTitleConfirmation} placeholder={t('confirmGroupTitle')} placeholderTextColor={colors.mutedText} style={fieldStyle} />
        <TextInput value={groupDeleteReason} onChangeText={setGroupDeleteReason} placeholder={t('deleteReason')} placeholderTextColor={colors.mutedText} maxLength={500} style={fieldStyle} />
        <Button label={t('deleteGroup')} variant="danger" loading={busy} onPress={() => void submitDeleteGroup()} />
      </BottomSheet>
      <BottomSheet visible={announcementCount !== null} title={t('announcementPreview')} onClose={() => setAnnouncementCount(null)}>
        <Text style={{ color: colors.text }}>{t('announcementCount', { count: announcementCount ?? 0 })}</Text>
        <Text style={{ color: colors.mutedText }}>{announcement}</Text>
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: announcementConfirmed }} onPress={() => setAnnouncementConfirmed((value) => !value)} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          <View style={{ width: 22, height: 22, borderWidth: 1, borderColor: colors.border, borderRadius: radii.sm, backgroundColor: announcementConfirmed ? colors.primary : 'transparent' }} />
          <Text style={{ flex: 1, color: colors.text }}>{t('announcementConfirm')}</Text>
        </Pressable>
        <Button label={t('sendAnnouncement')} loading={busy} disabled={!announcementConfirmed} onPress={() => void submitAnnouncement()} />
      </BottomSheet>
      <Toast message={toast} visible={Boolean(toast)} tone="success" />
    </View>
  );
}
