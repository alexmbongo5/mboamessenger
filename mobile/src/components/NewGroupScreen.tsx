import * as Crypto from 'expo-crypto';
import { useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeIn, FadeInDown, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import {
  conversationApi,
  getApiErrorMessage,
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
  useGroupAvatarPicker,
  type GroupAvatarCrop,
  type GroupAvatarPickResult,
  type GroupAvatarSource,
} from '../hooks/useGroupAvatarPicker';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { GroupAvatarCropModal } from './GroupAvatarCropModal';

const MAX_SELECTED = 49;

function initials(value: string): string {
  return value.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

export function NewGroupScreen() {
  const { colors } = useTheme();
  const {
    pick: pickGroupAvatar,
    prepareCrop,
    fromWebFile,
    discard,
    openSettings,
  } = useGroupAvatarPicker();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const accessToken = useAuthStore((state) => state.accessToken);
  const isOnline = useSyncStore((state) => state.isOnline);
  const [step, setStep] = useState<1 | 2>(1);
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<SearchUser[]>([]);
  const [selected, setSelected] = useState<SearchUser[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [photoUri, setPhotoUri] = useState('');
  const [cropDraft, setCropDraft] = useState<Extract<GroupAvatarPickResult, { status: 'selected' }> | null>(null);
  const [permissionSource, setPermissionSource] = useState<GroupAvatarSource | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [avatarUploadProgress, setAvatarUploadProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState('');
  const avatarUploadController = useRef<AbortController | null>(null);
  const creationController = useRef<AbortController | null>(null);
  const creationIntent = useRef<{ fingerprint: string; clientId: string } | null>(null);
  const progress = useSharedValue(0);
  const createDisabled = isGroupCreationDisabled(isOnline, isCreating);
  const fabUnavailable = step === 2 && createDisabled;
  const fabStyle = useAnimatedStyle(() => ({
    transform: [{ scale: withSpring(0.94 + progress.value * 0.06) }],
  }));
  const fabAvailabilityStyle = useAnimatedStyle(() => ({
    opacity: withTiming(fabUnavailable ? 0.4 : 1, { duration: 200 }),
  }), [fabUnavailable]);
  const normalizedQuery = query.trim();
  const showResults = normalizedQuery.length >= 2;

  useEffect(() => {
    if (!accessToken || !showResults || step !== 1) {
      setUsers([]);
      setIsSearching(false);
      return;
    }
    if (isOnline !== true) {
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
  }, [accessToken, isOnline, normalizedQuery, showResults, step]);

  useEffect(() => () => {
    creationController.current?.abort();
    avatarUploadController.current?.abort();
  }, []);

  useEffect(() => {
    if (isOnline !== false) return;
    creationController.current?.abort();
    avatarUploadController.current?.abort();
    setIsCreating(false);
    setErrorMessage('');
  }, [isOnline]);

  useEffect(() => {
    if (step !== 2 || Platform.OS !== 'web') return;
    const onDragOver = (event: DragEvent) => {
      if (Array.from(event.dataTransfer?.items ?? []).some((item) =>
        item.kind === 'file' && item.type.startsWith('image/'),
      )) {
        event.preventDefault();
      }
    };
    const onDrop = (event: DragEvent) => {
      const file = Array.from(event.dataTransfer?.files ?? [])
        .find((item) => item.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      void fromWebFile(file).then((result) => {
        if (result.status === 'selected') {
          if (cropDraft) discard(cropDraft.uri);
          setCropDraft(result);
        }
      }).catch((error: unknown) => {
        setErrorMessage(getApiErrorMessage(error, 'Impossible de lire l’image déposée.'));
      });
    };
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
    };
  }, [cropDraft, discard, fromWebFile, step]);

  const selectedIds = useMemo(() => new Set(selected.map((user) => user.id)), [selected]);

  const toggleUser = (user: SearchUser) => {
    setErrorMessage('');
    if (selectedIds.has(user.id)) {
      setSelected((current) => current.filter((item) => item.id !== user.id));
    } else if (selected.length >= MAX_SELECTED) {
      setErrorMessage('Un groupe peut compter au maximum 50 personnes, toi compris.');
    } else {
      setSelected((current) => [...current, user]);
    }
  };

  const pickPhoto = async (source: GroupAvatarSource) => {
    setPermissionSource(null);
    setErrorMessage('');
    try {
      const result = await pickGroupAvatar(source);
      if (result.status === 'cancelled') return;
      if (result.status === 'permission-denied') {
        setPermissionSource(result.source);
        setErrorMessage(result.source === 'camera'
          ? 'Autorise l’accès à la caméra pour prendre une photo du groupe.'
          : 'Autorise l’accès aux photos pour choisir une image du groupe.');
        return;
      }
      if (result.requiresCrop) setCropDraft(result);
      else setPhotoUri(result.uri);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir la caméra ou la galerie.'));
    }
  };

  const confirmPhotoCrop = async (crop: GroupAvatarCrop) => {
    if (!cropDraft) return;
    setErrorMessage('');
    try {
      const prepared = await prepareCrop(cropDraft.uri, crop);
      setPhotoUri(prepared);
      discard(cropDraft.uri);
      setCropDraft(null);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de préparer la photo recadrée.'));
    }
  };

  const cancelPhotoCrop = () => {
    if (cropDraft) discard(cropDraft.uri);
    setCropDraft(null);
  };

  const continueOrCreate = async () => {
    if (step === 1) {
      if (selected.length < 2) {
        setErrorMessage('Sélectionne au moins 2 personnes pour créer un groupe.');
        return;
      }
      Keyboard.dismiss();
      progress.value = 1;
      setErrorMessage('');
      setStep(2);
      return;
    }
    if (!accessToken) return;
    if (isOnline !== true) return;
    if (title.trim().length < 2) {
      setErrorMessage('Le nom du groupe doit contenir au moins 2 caractères.');
      return;
    }
    setIsCreating(true);
    setErrorMessage('');
    const userIds = selected.map((user) => user.id);
    const fingerprint = JSON.stringify({
      title: title.trim(),
      description: description.trim(),
      userIds: [...userIds].sort(),
    });
    if (creationIntent.current?.fingerprint !== fingerprint) {
      creationIntent.current = { fingerprint, clientId: Crypto.randomUUID() };
    }
    const clientId = creationIntent.current.clientId;
    const controller = new AbortController();
    creationController.current = controller;
    try {
      const conversation = await conversationApi.createGroup({
        title: title.trim(),
        description: description.trim(),
        userIds,
        clientId,
      }, accessToken, controller.signal);
      if (photoUri) {
        const uploadController = new AbortController();
        avatarUploadController.current = uploadController;
        try {
          await conversationApi.uploadGroupAvatar(
            conversation.id,
            photoUri,
            accessToken,
            uploadController.signal,
            setAvatarUploadProgress,
          );
        } catch (error) {
          if (!uploadController.signal.aborted) {
            const message = getApiErrorMessage(
              error,
              'La photo n’a pas pu être envoyée. Tu pourras la modifier depuis la fiche du groupe.',
            );
            if (message) Alert.alert('Groupe créé sans photo', message);
          }
        } finally {
          avatarUploadController.current = null;
          setAvatarUploadProgress(0);
        }
      }
      router.replace({ pathname: '/(app)/conversation/[id]', params: { id: conversation.id } });
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de créer le groupe.'));
    } finally {
      if (creationController.current === controller) creationController.current = null;
      setIsCreating(false);
    }
  };

  const renderUser = (user: SearchUser) => {
    const isSelected = selectedIds.has(user.id);
    return (
      <Pressable
        key={user.id}
        accessibilityRole="checkbox"
        accessibilityLabel={`${user.displayName}, @${user.username}`}
        accessibilityState={{ checked: isSelected }}
        onPress={() => toggleUser(user)}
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
          <Username name={user.displayName} isVerified={user.isVerified} fontSize={typography.body} textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }} />
          <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>@{user.username} · Sur mboa</Text>
        </View>
        <View style={{
          width: 24, height: 24, borderRadius: radii.pill,
          borderWidth: 1.5, borderColor: isSelected ? colors.primary : colors.border,
          backgroundColor: isSelected ? colors.primary : 'transparent',
          alignItems: 'center', justifyContent: 'center',
        }}>
          {isSelected ? <AppIcon name="check" size={14} color={colors.onPrimary} /> : null}
        </View>
      </Pressable>
    );
  };

  return (
    <>
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
    >
      <View style={{
        minHeight: 58, flexDirection: 'row', alignItems: 'center',
        paddingHorizontal: spacing.lg, gap: spacing.md, backgroundColor: colors.surface,
      }}>
        <AppIconButton name="back" label="Retour" onPress={() => step === 2 ? setStep(1) : router.back()} color={colors.text} />
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.title }}>Nouveau groupe</Text>
          <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>Étape {step} sur 2</Text>
        </View>
        <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
          {selected.length} sélectionné{selected.length > 1 ? 's' : ''}
        </Text>
      </View>
      {step === 1 ? (
        <>
          <View style={{
            minHeight: 54, margin: spacing.md, paddingHorizontal: spacing.md,
            flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
            backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: radii.lg,
          }}>
            <AppIcon name="search" size={18} color={colors.mutedText} />
            <TextInput
              accessibilityLabel="Rechercher des membres par nom ou nom d’utilisateur"
              value={query}
              onChangeText={(value) => { setQuery(value); setErrorMessage(''); }}
              placeholder="Rechercher des membres"
              placeholderTextColor={colors.mutedText}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              style={{ flex: 1, minHeight: 46, color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}
            />
            {query ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Effacer la recherche" onPress={() => setQuery('')}
                style={{ minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' }}>
                <AppIcon name="close" size={18} color={colors.mutedText} />
              </Pressable>
            ) : null}
          </View>
          {selected.length > 0 ? (
            <Animated.ScrollView
              horizontal
              entering={FadeIn.duration(160)}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: spacing.md, paddingHorizontal: spacing.lg, paddingBottom: spacing.md }}
            >
              {selected.map((user) => (
                <Pressable key={user.id} accessibilityRole="button" accessibilityLabel={`Retirer ${user.displayName}`}
                  onPress={() => toggleUser(user)} style={{ width: 66, alignItems: 'center', gap: spacing.xs }}>
                  <View>
                    <Avatar name={user.displayName} initials={initials(user.displayName)} size={48}
                      source={user.avatarUrl ? { uri: user.avatarUrl } : undefined} />
                    <View style={{
                      position: 'absolute', top: -3, right: -3, width: 20, height: 20, borderRadius: radii.pill,
                      backgroundColor: colors.danger, alignItems: 'center', justifyContent: 'center',
                      borderColor: colors.background, borderWidth: 2,
                    }}>
                      <AppIcon name="close" size={12} color={colors.onDanger} />
                    </View>
                  </View>
                  <Username name={user.displayName} isVerified={user.isVerified} fontSize={10} style={{ width: 64, justifyContent: 'center' }} textStyle={{ textAlign: 'center', color: colors.mutedText }} />
                </Pressable>
              ))}
            </Animated.ScrollView>
          ) : null}
          {errorMessage ? (
            <Text accessibilityRole="alert" style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm, color: colors.danger, fontSize: typography.secondary }}>
              {errorMessage}
            </Text>
          ) : null}
          <View style={{ flex: 1 }}>
            {showResults && isSearching ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md }}>
                <ActivityIndicator color={colors.primary} />
                <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Recherche…</Text>
              </View>
            ) : showResults && users.length ? (
              <FlatList
                data={users}
                keyExtractor={(user) => user.id}
                renderItem={({ item }) => renderUser(item)}
                keyboardShouldPersistTaps="handled"
              />
            ) : showResults ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl }}>
                <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>Aucun utilisateur trouvé</Text>
              </View>
            ) : (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl }}>
                <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                  Sélectionne les membres du groupe
                </Text>
                <Text style={{ marginTop: spacing.xs, color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center' }}>
                  Recherche par nom ou nom d’utilisateur. Le groupe peut contenir jusqu’à 50 personnes.
                </Text>
              </View>
            )}
          </View>
        </>
      ) : (
        <Animated.ScrollView
          entering={FadeInDown.duration(200)}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: spacing.lg, padding: spacing.lg, paddingBottom: 120 }}
        >
          <View style={{ alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md }}>
            {photoUri ? (
              <Image source={{ uri: photoUri }} accessibilityLabel="Aperçu de la photo du groupe"
                style={{ width: 104, height: 104, borderRadius: radii.pill, backgroundColor: colors.raised }} />
            ) : (
              <View style={{
                width: 104, height: 104, borderRadius: radii.pill, backgroundColor: colors.primarySoft,
                alignItems: 'center', justifyContent: 'center',
              }}>
                <AppIcon name="chats" size={36} color={colors.primary} />
              </View>
            )}
            <View style={{ flexDirection: 'row', gap: spacing.sm }}>
              {Platform.OS !== 'web' ? (
                <Pressable accessibilityRole="button" onPress={() => void pickPhoto('camera')}
                  style={{ minHeight: 44, paddingHorizontal: spacing.md, justifyContent: 'center', borderRadius: radii.md, backgroundColor: colors.surface }}>
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Caméra</Text>
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" onPress={() => void pickPhoto('library')}
                style={{ minHeight: 44, paddingHorizontal: spacing.md, justifyContent: 'center', borderRadius: radii.md, backgroundColor: colors.surface }}>
                <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                  {Platform.OS === 'web' ? 'Choisir une image' : 'Galerie'}
                </Text>
              </Pressable>
              {photoUri ? (
                <Pressable accessibilityRole="button" accessibilityLabel="Retirer la photo" onPress={() => setPhotoUri('')}
                  style={{ minHeight: 44, paddingHorizontal: spacing.md, justifyContent: 'center' }}>
                  <Text style={{ color: colors.danger, fontSize: typography.secondary }}>Retirer</Text>
                </Pressable>
              ) : null}
            </View>
            {Platform.OS === 'web' ? (
              <Text style={{ color: colors.mutedText, fontSize: typography.caption, textAlign: 'center' }}>
                Tu peux aussi déposer une image JPEG, PNG ou WebP ici.
              </Text>
            ) : null}
            {isCreating && photoUri ? (
              <View style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                <Text accessibilityLiveRegion="polite" style={{ color: colors.mutedText, fontSize: typography.caption }}>
                  Envoi de la photo… {avatarUploadProgress} %
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Annuler l’envoi de la photo"
                  onPress={() => avatarUploadController.current?.abort()}
                  style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.danger, fontSize: typography.caption }}>Annuler</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
          <View style={{ gap: spacing.xs }}>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Nom du groupe</Text>
            <TextInput
              accessibilityLabel="Nom du groupe"
              value={title}
              onChangeText={(value) => { setTitle(value); setErrorMessage(''); }}
              placeholder="Ex. Famille"
              placeholderTextColor={colors.mutedText}
              maxLength={60}
              autoCapitalize="sentences"
              style={{
                minHeight: 52, paddingHorizontal: spacing.md, borderRadius: radii.md,
                borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
                color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body,
              }}
            />
          </View>
          <View style={{ gap: spacing.xs }}>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Description (facultative)</Text>
            <TextInput
              accessibilityLabel="Description du groupe"
              value={description}
              onChangeText={setDescription}
              placeholder="De quoi parle ce groupe ?"
              placeholderTextColor={colors.mutedText}
              maxLength={500}
              multiline
              numberOfLines={3}
              style={{
                minHeight: 88, padding: spacing.md, borderRadius: radii.md,
                borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
                color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body,
                textAlignVertical: 'top',
              }}
            />
          </View>
          <View style={{ gap: spacing.sm }}>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
              Membres · {selected.length + 1}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface }}>
              <Avatar name="Toi" initials="T" size={40} />
              <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Toi · Administrateur</Text>
            </View>
            {selected.map((user) => (
              <View key={user.id} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface }}>
                <Avatar name={user.displayName} initials={initials(user.displayName)} size={40}
                  source={user.avatarUrl ? { uri: user.avatarUrl } : undefined} />
                <View style={{ flex: 1 }}>
                  <Username name={user.displayName} isVerified={user.isVerified} fontSize={typography.secondary} textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }} />
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>@{user.username}</Text>
                </View>
              </View>
            ))}
          </View>
          {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>{errorMessage}</Text> : null}
          {permissionSource ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Ouvrir les réglages pour autoriser l’accès aux photos"
              onPress={() => {
                void openSettings().catch((error: unknown) => {
                  console.warn('Impossible d’ouvrir les réglages des photos.', error);
                  setErrorMessage('Ouvre les réglages de ton appareil pour autoriser l’accès aux photos.');
                });
              }}
              style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}
            >
              <Text style={{ color: colors.primary, fontSize: typography.secondary }}>Ouvrir les réglages</Text>
            </Pressable>
          ) : null}
        </Animated.ScrollView>
      )}
      <Animated.View style={[
        { position: 'absolute', right: spacing.lg, bottom: Math.max(insets.bottom, spacing.lg) + spacing.md },
        fabStyle,
        fabAvailabilityStyle,
      ]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={step === 1 ? 'Continuer' : 'Créer le groupe'}
          accessibilityState={{ disabled: isCreating || (step === 2 && createDisabled) }}
          disabled={isCreating || (step === 2 && createDisabled)}
          onPress={() => void continueOrCreate()}
          style={({ pressed }) => ({
            minWidth: 58, height: 58, paddingHorizontal: spacing.lg,
            borderRadius: radii.pill, backgroundColor: fabUnavailable ? colors.mutedText : colors.primary,
            alignItems: 'center', justifyContent: 'center',
            opacity: pressed || isCreating ? 0.82 : 1,
            shadowColor: '#000', shadowOpacity: 0.16, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 5,
          })}
        >
          {isCreating ? <ActivityIndicator color={colors.onPrimary} /> : (
            <AppIcon name={step === 1 ? 'chevronRight' : 'check'} size={22} color={colors.onPrimary} />
          )}
        </Pressable>
      </Animated.View>
    </KeyboardAvoidingView>
    {cropDraft ? (
      <GroupAvatarCropModal
        visible
        uri={cropDraft.uri}
        imageWidth={cropDraft.width}
        imageHeight={cropDraft.height}
        onCancel={cancelPhotoCrop}
        onConfirm={confirmPhotoCrop}
      />
    ) : null}
    </>
  );
}
