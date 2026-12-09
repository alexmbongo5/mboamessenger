import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { blocksApi, getApiErrorMessage, type BlockedContact } from '../api/client';
import { getLocalPreference } from '../data/localDatabase';
import { replaceBlockedContactsCache, updateBlockedContactCache } from '../data/blockedContacts';
import { useAuthStore } from '../store/auth';
import { useSyncStore } from '../store/sync';
import { realtimeSocketManager } from '../realtime/socketManager';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { AdinkraPattern } from './AdinkraPattern';
import { AppIcon } from './AppIcon';
import { Username } from './Username';
import { Avatar } from './Avatar';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Header } from './Header';
import { Toast } from './Toast';

function isBlockedContact(value: unknown): value is BlockedContact {
  if (typeof value !== 'object' || value === null) return false;
  const contact = value as Record<string, unknown>;
  return typeof contact.userId === 'string'
    && typeof contact.displayName === 'string'
    && (typeof contact.avatarUrl === 'string' || contact.avatarUrl === null)
    && typeof contact.createdAt === 'string';
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '').join('');
}

export function BlockedContactsScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const userId = useAuthStore((state) => state.user?.id);
  const isOnline = useSyncStore((state) => state.isOnline);
  const [contacts, setContacts] = useState<BlockedContact[]>([]);
  const [loading, setLoading] = useState(true);
  const [workingUserId, setWorkingUserId] = useState<string>();
  const [errorMessage, setErrorMessage] = useState('');
  const [toastMessage, setToastMessage] = useState('');
  const cacheKey = userId ? `blocked-contacts:${userId}` : '';

  const refresh = useCallback(async () => {
    if (!cacheKey || !accessToken || !userId) return;
    setErrorMessage('');
    if (isOnline === false) {
      const cached = await getLocalPreference(cacheKey);
      setContacts(Array.isArray(cached) ? cached.filter(isBlockedContact) : []);
      setLoading(false);
      return;
    }
    try {
      const next = await blocksApi.listAll(accessToken);
      setContacts(next);
      await replaceBlockedContactsCache(userId, next);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les contacts bloqués.'));
    } finally {
      setLoading(false);
    }
  }, [accessToken, cacheKey, isOnline, userId]);

  useEffect(() => {
    let active = true;
    if (!cacheKey) return;
    void (async () => {
      const cached = await getLocalPreference(cacheKey);
      if (active && Array.isArray(cached)) setContacts(cached.filter(isBlockedContact));
      if (active) await refresh();
    })().catch((error: unknown) => {
      console.error('Impossible de lire les contacts bloqués en cache.', error);
      if (active) {
        setErrorMessage('Impossible de lire les contacts bloqués enregistrés sur cet appareil.');
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [cacheKey, refresh]);

  useEffect(() => {
    if (!accessToken || !userId) return;
    return realtimeSocketManager.subscribeInbox(userId, accessToken, (event) => {
      if (event.type === 'blocks_updated' && event.data.userId === userId) {
        void refresh();
      }
    });
  }, [accessToken, refresh, userId]);

  useEffect(() => {
    if (!toastMessage) return;
    const timer = setTimeout(() => setToastMessage(''), 2400);
    return () => clearTimeout(timer);
  }, [toastMessage]);

  const unblock = (contact: BlockedContact) => {
    if (!accessToken || isOnline === false) return;
    Alert.alert(
      `Débloquer ${contact.displayName} ?`,
      'Cette personne pourra de nouveau t’envoyer des messages.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Débloquer',
          onPress: () => {
            setWorkingUserId(contact.userId);
            void blocksApi.unblock(contact.userId, accessToken)
              .then(async () => {
                const next = contacts.filter((item) => item.userId !== contact.userId);
                setContacts(next);
                if (userId) await updateBlockedContactCache(userId, contact.userId, false);
                setErrorMessage('');
                setToastMessage(`${contact.displayName} débloqué`);
              })
              .catch((error: unknown) => {
                setErrorMessage(getApiErrorMessage(error, 'Impossible de débloquer ce contact.'));
              })
              .finally(() => setWorkingUserId(undefined));
          },
        },
      ],
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header title="Contacts bloqués" onBack={() => router.back()} />
      <View style={{ flex: 1, overflow: 'hidden' }}>
        <AdinkraPattern opacity={0.04} />
        {loading && !contacts.length ? (
          <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : errorMessage && !contacts.length ? (
          <View style={{ flex: 1, padding: spacing.lg, justifyContent: 'center', gap: spacing.md }}>
            <EmptyState title="Liste indisponible" description={errorMessage} icon="warning" />
            <Button label="Réessayer" onPress={() => void refresh()} disabled={isOnline === false} />
          </View>
        ) : contacts.length === 0 ? (
          <EmptyState
            title="Aucun contact bloqué"
            description="Les personnes que tu bloques apparaîtront ici. Tu pourras les débloquer à tout moment."
            icon="users"
          />
        ) : (
          <ScrollView contentContainerStyle={{ padding: spacing.md, gap: spacing.xs, paddingBottom: spacing.xxl }}>
            {isOnline === false ? (
              <Text style={{ padding: spacing.md, color: colors.mutedText, fontSize: typography.caption }}>
                Liste enregistrée sur cet appareil · reconnecte-toi pour la mettre à jour.
              </Text>
            ) : null}
            {contacts.map((contact) => (
              <View
                key={contact.userId}
                style={{
                  minHeight: 72,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: spacing.md,
                  padding: spacing.md,
                  borderRadius: radii.md,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface,
                }}
              >
                <Avatar
                  name={contact.displayName}
                  initials={initials(contact.displayName)}
                  source={contact.avatarUrl ? { uri: contact.avatarUrl } : undefined}
                />
                <Username name={contact.displayName} isVerified={contact.isVerified} fontSize={typography.secondary} style={{ flex: 1 }} textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }} />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Débloquer ${contact.displayName}`}
                  accessibilityState={{ disabled: isOnline === false || workingUserId === contact.userId }}
                  disabled={isOnline === false || workingUserId === contact.userId}
                  onPress={() => unblock(contact)}
                  style={{
                    minHeight: 44,
                    minWidth: 92,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: spacing.xs,
                    paddingHorizontal: spacing.sm,
                    borderRadius: radii.pill,
                    backgroundColor: colors.primarySoft,
                    opacity: isOnline === false || workingUserId === contact.userId ? 0.55 : 1,
                  }}
                >
                  {workingUserId === contact.userId
                    ? <ActivityIndicator size="small" color={colors.primary} />
                    : <AppIcon name="close" size={16} color={colors.primary} />}
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                    Débloquer
                  </Text>
                </Pressable>
              </View>
            ))}
          </ScrollView>
        )}
      </View>
      <Toast message={errorMessage || toastMessage} visible={Boolean(errorMessage || toastMessage)} tone={errorMessage ? 'error' : 'success'} />
    </View>
  );
}
