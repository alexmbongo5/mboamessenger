import { useCallback, useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { Pressable, Text, TextInput, View, Modal, Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import Animated, { FadeInDown } from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import {
  conversationApi,
  getApiErrorMessage,
  type GroupParticipant,
  type SearchUser,
  usersApi,
} from '../api/client';
import { useAuthStore } from '../store/auth';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { Avatar } from './Avatar';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Input } from './Input';
import { Skeleton } from './Skeleton';
import {
  useGroupAvatarPicker,
  type GroupAvatarCrop,
  type GroupAvatarPickResult,
  type GroupAvatarSource,
} from '../hooks/useGroupAvatarPicker';
import { useSyncStore } from '../store/sync';
import { GroupAvatarCropModal } from './GroupAvatarCropModal';
import { AppIcon } from './AppIcon';
import { Username } from './Username';
import { Toast } from './Toast';

type GroupManagementSheetProps = {
  visible: boolean;
  conversationId: string;
  groupTitle: string;
  groupDescription?: string | null;
  avatarUrl?: string | null;
  groupInfoPermission?: 'admins' | 'members';
  onClose: () => void;
  onChanged: () => void;
  onLeave: () => void;
};

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
}

export function GroupManagementSheet({
  visible,
  conversationId,
  groupTitle,
  groupDescription,
  avatarUrl,
  groupInfoPermission = 'admins',
  onClose,
  onChanged,
  onLeave,
}: GroupManagementSheetProps) {
  const { colors } = useTheme();
  const {
    pick: pickGroupAvatar,
    prepareCrop,
    fromWebFile,
    discard,
    openSettings,
  } = useGroupAvatarPicker();
  const accessToken = useAuthStore((state) => state.accessToken);
  const currentUser = useAuthStore((state) => state.user);
  const isOnline = useSyncStore((state) => state.isOnline);
  const [participants, setParticipants] = useState<GroupParticipant[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchResults, setSearchResults] = useState<SearchUser[]>([]);
  const [description, setDescription] = useState(groupDescription ?? '');
  const [title, setTitle] = useState(groupTitle);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [optimisticAvatarUrl, setOptimisticAvatarUrl] = useState<string | null | undefined>();
  const [cropDraft, setCropDraft] = useState<Extract<GroupAvatarPickResult, { status: 'selected' }> | null>(null);
  const [avatarOptionsVisible, setAvatarOptionsVisible] = useState(false);
  const [avatarPreviewVisible, setAvatarPreviewVisible] = useState(false);
  const [confirmAvatarRemoval, setConfirmAvatarRemoval] = useState(false);
  const [isRemovingAvatar, setIsRemovingAvatar] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');
  const [infoPermission, setInfoPermission] = useState(groupInfoPermission);
  const [isUpdatingPermission, setIsUpdatingPermission] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [permissionSource, setPermissionSource] = useState<GroupAvatarSource | null>(null);
  const [busyParticipantId, setBusyParticipantId] = useState('');
  const [confirmRemovalId, setConfirmRemovalId] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const avatarUploadController = useRef<AbortController | null>(null);
  const canEditGroupInfo = isAdmin || infoPermission === 'members';
  const displayedAvatarUrl = optimisticAvatarUrl === undefined ? avatarUrl : optimisticAvatarUrl;
  const canChangeAvatar = canEditGroupInfo && isOnline !== false && !isUploadingAvatar && !isRemovingAvatar;

  useEffect(() => () => {
    avatarUploadController.current?.abort();
  }, []);

  useEffect(() => {
    setOptimisticAvatarUrl(undefined);
  }, [avatarUrl]);

  const loadParticipants = useCallback(async () => {
    if (!accessToken) return undefined;
    const result = await conversationApi.getParticipants(conversationId, accessToken);
    setParticipants(result.participants);
    setIsAdmin(result.isAdmin);
    return result.participants;
  }, [accessToken, conversationId]);

  const refreshParticipants = useCallback(async (reportError = true) => {
    if (!accessToken) return;
    setIsLoading(true);
    setErrorMessage('');
    try {
      await loadParticipants();
    } catch (error) {
      if (reportError) {
        setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les membres du groupe.'));
      }
    } finally {
      setIsLoading(false);
    }
  }, [accessToken, loadParticipants]);

  useEffect(() => {
    if (visible) void refreshParticipants();
  }, [refreshParticipants, visible]);

  useEffect(() => {
    setTitle(groupTitle);
    setDescription(groupDescription ?? '');
  }, [groupDescription, groupTitle]);

  useEffect(() => {
    setInfoPermission(groupInfoPermission);
  }, [groupInfoPermission]);

  useEffect(() => {
    if (!successMessage) return;
    const timeout = setTimeout(() => setSuccessMessage(''), 2400);
    return () => clearTimeout(timeout);
  }, [successMessage]);

  useEffect(() => {
    if (!visible || Platform.OS !== 'web' || !canEditGroupInfo || isOnline === false) return;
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
          setAvatarOptionsVisible(false);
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
  }, [canEditGroupInfo, cropDraft, discard, fromWebFile, isOnline, visible]);

  useEffect(() => {
    if (!visible || !isAdmin || !accessToken || searchText.trim().length < 2) {
      setSearchResults([]);
      return;
    }
    let active = true;
    const timeout = setTimeout(() => {
      usersApi.search(searchText, accessToken)
        .then((results) => { if (active) setSearchResults(results); })
        .catch((error: unknown) => {
          if (active) setErrorMessage(getApiErrorMessage(error, 'Impossible de rechercher les utilisateurs.'));
        });
    }, 280);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [accessToken, isAdmin, searchText, visible]);

  const addParticipant = async (user: SearchUser) => {
    if (!accessToken) return;
    setIsAdding(true);
    setErrorMessage('');
    try {
      const participant = await conversationApi.addParticipantById(conversationId, user.id, accessToken);
      setSearchText('');
      setSearchResults([]);
      setParticipants((current) => [
        ...current.filter((item) => item.id !== participant.id),
        participant,
      ]);
      await refreshParticipants(false);
      setSuccessMessage('Membre ajouté au groupe');
      onChanged();
    } catch (error) {
      try {
        const latestParticipants = await loadParticipants();
        if (latestParticipants?.some((participant) => participant.id === user.id)) {
          setSearchText('');
          setSearchResults([]);
          setErrorMessage('');
          setSuccessMessage('Membre ajouté au groupe');
          onChanged();
          return;
        }
      } catch (verificationError) {
        console.error('Impossible de vérifier l’ajout du membre après une erreur de réponse.', verificationError);
      }
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ajouter cette personne.'));
    } finally {
      setIsAdding(false);
    }
  };

  const updateProfile = async () => {
    if (!accessToken || !canEditGroupInfo || isOnline === false) {
      if (isOnline === false) setErrorMessage('Connecte-toi à Internet pour modifier les informations du groupe.');
      return;
    }
    setIsSavingProfile(true);
    setErrorMessage('');
    try {
      await conversationApi.updateGroupProfile(conversationId, {
        title: title.trim(),
        description: description.trim(),
      }, accessToken);
      onChanged();
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de modifier les informations du groupe.'));
    } finally {
      setIsSavingProfile(false);
    }
  };

  const uploadAvatar = async (uri: string): Promise<boolean> => {
    if (!accessToken || isOnline === false) {
      setErrorMessage('Connecte-toi à Internet pour modifier l’icône du groupe.');
      return false;
    }
    const previousAvatarUrl = optimisticAvatarUrl;
    const controller = new AbortController();
    avatarUploadController.current = controller;
    setIsUploadingAvatar(true);
    setUploadProgress(0);
    setOptimisticAvatarUrl(uri);
    try {
      const updated = await conversationApi.uploadGroupAvatar(
        conversationId,
        uri,
        accessToken,
        controller.signal,
        setUploadProgress,
      );
      setOptimisticAvatarUrl(updated.avatarUrl);
      setSuccessMessage('Icône du groupe mise à jour');
      onChanged();
      return true;
    } catch (error) {
      setOptimisticAvatarUrl(previousAvatarUrl);
      if (!controller.signal.aborted) {
        setErrorMessage(getApiErrorMessage(error, 'Impossible de modifier la photo du groupe.'));
      }
      return false;
    } finally {
      avatarUploadController.current = null;
      setIsUploadingAvatar(false);
      setUploadProgress(0);
    }
  };

  const chooseAvatar = async (source: GroupAvatarSource) => {
    if (!accessToken || !canChangeAvatar) return;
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
      if (result.requiresCrop) {
        setAvatarOptionsVisible(false);
        setCropDraft(result);
        return;
      }
      await uploadAvatar(result.uri);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir la caméra ou la galerie.'));
    }
  };

  const cancelAvatarUpload = () => {
    avatarUploadController.current?.abort();
  };

  const confirmCrop = async (crop: GroupAvatarCrop) => {
    if (!cropDraft) return;
    const draft = cropDraft;
    setErrorMessage('');
    try {
      const preparedUri = await prepareCrop(draft.uri, crop);
      setCropDraft(null);
      await uploadAvatar(preparedUri);
      discard(draft.uri);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de préparer la photo recadrée.'));
    }
  };

  const cancelCrop = () => {
    if (isUploadingAvatar) cancelAvatarUpload();
    if (cropDraft) discard(cropDraft.uri);
    setCropDraft(null);
  };

  const lightHaptic = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
      console.warn('Retour haptique indisponible.', error);
    });
  };

  const removeAvatar = async () => {
    if (!accessToken || isOnline === false || !displayedAvatarUrl) return;
    const previousAvatarUrl = displayedAvatarUrl;
    setIsRemovingAvatar(true);
    setOptimisticAvatarUrl(null);
    setErrorMessage('');
    try {
      const updated = await conversationApi.deleteGroupAvatar(conversationId, accessToken);
      setOptimisticAvatarUrl(updated.avatarUrl);
      setSuccessMessage('Icône du groupe supprimée');
      setConfirmAvatarRemoval(false);
      setAvatarOptionsVisible(false);
      onChanged();
    } catch (error) {
      setOptimisticAvatarUrl(previousAvatarUrl);
      setErrorMessage(getApiErrorMessage(error, 'Impossible de supprimer l’icône du groupe.'));
    } finally {
      setIsRemovingAvatar(false);
    }
  };

  const changeInfoPermission = async (permission: 'admins' | 'members') => {
    if (!accessToken || !isAdmin || isOnline === false || isUpdatingPermission) return;
    setIsUpdatingPermission(true);
    setErrorMessage('');
    try {
      await conversationApi.updateGroupInfoPermission(conversationId, permission, accessToken);
      setInfoPermission(permission);
      onChanged();
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de modifier les autorisations du groupe.'));
    } finally {
      setIsUpdatingPermission(false);
    }
  };

  const updateRole = async (participant: GroupParticipant) => {
    if (!accessToken) return;
    setBusyParticipantId(participant.id);
    setErrorMessage('');
    try {
      await conversationApi.updateParticipantRole(
        conversationId,
        participant.id,
        participant.role === 'admin' ? 'member' : 'admin',
        accessToken,
      );
      await refreshParticipants();
      onChanged();
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de modifier ce rôle.'));
    } finally {
      setBusyParticipantId('');
    }
  };

  const removeParticipant = async (participant: GroupParticipant) => {
    if (!accessToken) return;
    setBusyParticipantId(participant.id);
    setErrorMessage('');
    try {
      await conversationApi.removeParticipant(conversationId, participant.id, accessToken);
      if (participant.id === currentUser?.id) {
        onClose();
        onLeave();
        return;
      }
      setConfirmRemovalId('');
      setParticipants((current) => current.filter((item) => item.id !== participant.id));
      await refreshParticipants(false);
      setSuccessMessage('Membre retiré du groupe');
      onChanged();
    } catch (error) {
      try {
        const latestParticipants = await loadParticipants();
        if (latestParticipants && !latestParticipants.some((item) => item.id === participant.id)) {
          setConfirmRemovalId('');
          setErrorMessage('');
          setSuccessMessage('Membre retiré du groupe');
          onChanged();
          return;
        }
      } catch (verificationError) {
        console.error('Impossible de vérifier le retrait du membre après une erreur de réponse.', verificationError);
      }
      setErrorMessage(getApiErrorMessage(error, 'Impossible de retirer cette personne.'));
    } finally {
      setBusyParticipantId('');
    }
  };

  return (
    <>
    <BottomSheet visible={visible} title={groupTitle} onClose={onClose} scrollable>
      <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
        {participants.length} sur 50 personnes · {isAdmin ? 'Administrateur·rice' : 'Membre'}
      </Text>
      <View style={{ alignItems: 'center', gap: spacing.md }}>
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Afficher la photo du groupe ${groupTitle}`}
            onPress={() => setAvatarPreviewVisible(true)}
          >
            {displayedAvatarUrl ? (
              <Image
                source={{ uri: displayedAvatarUrl }}
                cachePolicy="disk"
                contentFit="cover"
                transition={160}
                accessibilityLabel={`Photo du groupe ${groupTitle}`}
                style={{ width: 112, height: 112, borderRadius: radii.pill, backgroundColor: colors.raised }}
              />
            ) : (
              <Avatar name={groupTitle} initials={getInitials(groupTitle)} size={112} />
            )}
          </Pressable>
          {isUploadingAvatar ? (
            <Svg
              pointerEvents="none"
              width={124}
              height={124}
              viewBox="0 0 124 124"
              style={{ position: 'absolute', top: -6, left: -6, transform: [{ rotate: '-90deg' }] }}
            >
              <Circle cx="62" cy="62" r="57" stroke={colors.border} strokeWidth="4" fill="none" />
              <Circle
                cx="62"
                cy="62"
                r="57"
                stroke={colors.primary}
                strokeWidth="4"
                strokeLinecap="round"
                strokeDasharray={`${2 * Math.PI * 57} ${2 * Math.PI * 57}`}
                strokeDashoffset={2 * Math.PI * 57 * (1 - uploadProgress / 100)}
                fill="none"
              />
            </Svg>
          ) : null}
          {canEditGroupInfo ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Modifier l’icône du groupe"
              accessibilityState={{ disabled: !canChangeAvatar }}
              disabled={!canChangeAvatar}
              onPress={() => {
                lightHaptic();
                setAvatarOptionsVisible(true);
              }}
              style={{
                position: 'absolute',
                right: -3,
                bottom: -3,
                width: 44,
                height: 44,
                borderRadius: radii.pill,
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 3,
                borderColor: colors.surface,
                backgroundColor: colors.primary,
                opacity: canChangeAvatar ? 1 : 0.55,
              }}
            >
              <AppIcon name="cameraFilled" size={18} color={colors.onPrimary} />
            </Pressable>
          ) : null}
        </View>
        <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
          {canEditGroupInfo ? 'Touchez la photo pour l’agrandir' : 'Photo du groupe'}
        </Text>
        {isOnline === false && canEditGroupInfo ? (
          <Text style={{ color: colors.mutedText, fontSize: typography.caption, textAlign: 'center' }}>
            Connecte-toi à Internet pour modifier l’icône du groupe.
          </Text>
        ) : null}
        {isUploadingAvatar ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <Text accessibilityLiveRegion="polite" style={{ color: colors.mutedText, fontSize: typography.caption }}>
              Envoi de la photo… {uploadProgress} %
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Annuler l’envoi de la photo"
              onPress={cancelAvatarUpload}
              style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ color: colors.danger, fontSize: typography.caption }}>Annuler</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      {avatarOptionsVisible ? (
        <Animated.View
          entering={FadeInDown.duration(180)}
          style={{ gap: spacing.xs, padding: spacing.md, borderRadius: radii.lg, backgroundColor: colors.raised }}
        >
          <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
            Photo du groupe
          </Text>
          {Platform.OS !== 'web' ? (
            <Pressable
              accessibilityRole="button"
              disabled={!canChangeAvatar}
              onPress={() => { lightHaptic(); void chooseAvatar('camera'); }}
              style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md, opacity: canChangeAvatar ? 1 : 0.5 }}
            >
              <AppIcon name="camera" size={20} color={colors.primary} />
              <Text style={{ color: colors.text, fontSize: typography.secondary }}>Prendre une photo</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={!canChangeAvatar}
            onPress={() => { lightHaptic(); void chooseAvatar('library'); }}
            style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md, opacity: canChangeAvatar ? 1 : 0.5 }}
          >
            <AppIcon name="gallery" size={20} color={colors.primary} />
            <Text style={{ color: colors.text, fontSize: typography.secondary }}>
              {Platform.OS === 'web' ? 'Choisir une image ou la déposer' : 'Choisir dans la galerie'}
            </Text>
          </Pressable>
          {displayedAvatarUrl ? (
            <Pressable
              accessibilityRole="button"
              disabled={!canChangeAvatar}
              onPress={() => { setConfirmAvatarRemoval(true); lightHaptic(); }}
              style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md, opacity: canChangeAvatar ? 1 : 0.5 }}
            >
              <AppIcon name="trash" size={20} color={colors.danger} />
              <Text style={{ color: colors.danger, fontSize: typography.secondary }}>Supprimer la photo</Text>
            </Pressable>
          ) : null}
          {confirmAvatarRemoval ? (
            <View style={{ gap: spacing.xs, paddingTop: spacing.sm }}>
              <Text style={{ color: colors.text, fontSize: typography.secondary }}>
                Supprimer définitivement la photo du groupe ?
              </Text>
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setConfirmAvatarRemoval(false)}
                  style={{ minWidth: 84, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Annuler</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={isRemovingAvatar || isOnline === false}
                  onPress={() => { lightHaptic(); void removeAvatar(); }}
                  style={{ minWidth: 88, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.danger, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                    {isRemovingAvatar ? 'Suppression…' : 'Supprimer'}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {Platform.OS === 'web' ? (
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
              Dépose une image JPEG, PNG ou WebP dans la fenêtre pour la recadrer.
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => { setAvatarOptionsVisible(false); setConfirmAvatarRemoval(false); }}
            style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>Annuler</Text>
          </Pressable>
        </Animated.View>
      ) : null}
      {canEditGroupInfo ? (
        <View style={{ gap: spacing.sm }}>
          <Input label="Nom du groupe" value={title} onChangeText={setTitle} maxLength={60} />
          <Input label="Description" value={description} onChangeText={setDescription} maxLength={500} multiline />
          <Button
            label="Enregistrer les informations"
            onPress={() => void updateProfile()}
            loading={isSavingProfile}
            disabled={isOnline === false}
          />
        </View>
      ) : groupDescription ? (
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>{groupDescription}</Text>
      ) : null}
      {isAdmin ? (
        <View style={{ gap: spacing.xs }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
            Qui peut modifier les infos du groupe ?
          </Text>
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            {([
              ['admins', 'Admins uniquement'],
              ['members', 'Tous les membres'],
            ] as const).map(([permission, label]) => {
              const selected = infoPermission === permission;
              return (
                <Pressable
                  key={permission}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected, disabled: isUpdatingPermission || isOnline === false }}
                  disabled={isUpdatingPermission || isOnline === false}
                  onPress={() => void changeInfoPermission(permission)}
                  style={{
                    minHeight: 44,
                    flex: 1,
                    alignItems: 'center',
                    justifyContent: 'center',
                    paddingHorizontal: spacing.sm,
                    borderRadius: radii.md,
                    borderWidth: 1,
                    borderColor: selected ? colors.primary : colors.border,
                    backgroundColor: selected ? colors.primarySoft : colors.surface,
                    opacity: isOnline === false ? 0.55 : 1,
                  }}
                >
                  <Text style={{ color: selected ? colors.primary : colors.text, fontSize: typography.caption, textAlign: 'center' }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      {isAdmin && participants.length < 50 ? (
        <View style={{ gap: spacing.sm }}>
          <Input
            label="Rechercher un membre"
            value={searchText}
            onChangeText={(value) => {
              setSearchText(value);
              setErrorMessage('');
            }}
            autoCapitalize="none"
          />
          {searchResults.map((user) => {
            const isAlreadyMember = participants.some((participant) => participant.id === user.id);
            return (
              <Pressable key={user.id} accessibilityRole="button" disabled={isAlreadyMember || isAdding}
                onPress={() => void addParticipant(user)}
                style={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.sm }}>
                <Avatar name={user.displayName} initials={getInitials(user.displayName)} size={36}
                  source={user.avatarUrl ? { uri: user.avatarUrl } : undefined} />
                <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 }}>
                  <Username name={user.displayName} isVerified={user.isVerified} textStyle={{ color: colors.text, fontSize: typography.secondary }} />
                  <Text style={{ color: colors.text, fontSize: typography.secondary }}> · @{user.username}</Text>
                </View>
                <Text style={{ color: isAlreadyMember ? colors.mutedText : colors.primary, fontSize: typography.caption }}>
                  {isAlreadyMember ? 'Déjà membre' : 'Ajouter'}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {errorMessage ? (
        <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>
          {errorMessage}
        </Text>
      ) : null}
      <Toast message={successMessage} visible={Boolean(successMessage)} tone="success" />
      {permissionSource ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Ouvrir les réglages pour autoriser l’accès à ${permissionSource === 'camera' ? 'la caméra' : 'aux photos'}`}
          onPress={() => {
            void openSettings().catch((error: unknown) => {
              console.warn('Impossible d’ouvrir les réglages de permission.', error);
              setErrorMessage(`Ouvre les réglages de ton appareil pour autoriser l’accès à ${permissionSource === 'camera' ? 'la caméra' : 'aux photos'}.`);
            });
          }}
          style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}
        >
          <Text style={{ color: colors.primary, fontSize: typography.secondary }}>Ouvrir les réglages</Text>
        </Pressable>
      ) : null}
      <View style={{ gap: spacing.sm }}>
        {isLoading ? (
          <>
            <Skeleton height={60} />
            <Skeleton height={60} />
            <Skeleton height={60} />
          </>
        ) : participants.length === 0 ? (
          <EmptyState title="Membres indisponibles" description={errorMessage || 'Réessaie de charger le groupe.'} />
        ) : (
          participants.map((participant) => {
            const isSelf = participant.id === currentUser?.id;
            const isBusy = busyParticipantId === participant.id;
            return (
              <View
                key={participant.id}
                style={{
                  minHeight: 60,
                  flexDirection: 'row',
                  alignItems: 'center',
                  padding: spacing.sm,
                  gap: spacing.md,
                  borderRadius: radii.md,
                  backgroundColor: colors.raised,
                }}
              >
                <Avatar
                  name={participant.displayName}
                  initials={getInitials(participant.displayName)}
                  size={40}
                />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Username
                    name={participant.displayName}
                    isVerified={participant.isVerified}
                    fontSize={typography.secondary}
                    textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}
                  >
                    {isSelf ? <Text style={{ color: colors.text }}> · toi</Text> : null}
                  </Username>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    {participant.role === 'admin' ? 'Administrateur·rice' : 'Membre'}
                  </Text>
                </View>
                {isAdmin && !confirmRemovalId && !isBusy ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      participant.role === 'admin'
                        ? `Rétrograder ${participant.displayName}`
                        : `Nommer ${participant.displayName} administrateur`
                    }
                    onPress={() => void updateRole(participant)}
                    style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                  >
                    <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                      {participant.role === 'admin' ? 'Retirer admin' : 'Nommer admin'}
                    </Text>
                  </Pressable>
                ) : null}
                {confirmRemovalId === participant.id ? (
                  <View style={{ flexDirection: 'row', gap: spacing.xs }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Confirmer le retrait"
                      disabled={isBusy}
                      onPress={() => void removeParticipant(participant)}
                      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                    >
                      <Text style={{ color: colors.danger, fontSize: typography.caption }}>Confirmer</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Annuler le retrait"
                      onPress={() => setConfirmRemovalId('')}
                      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                    >
                      <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>Annuler</Text>
                    </Pressable>
                  </View>
                ) : isAdmin || isSelf ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isSelf ? 'Quitter le groupe' : `Retirer ${participant.displayName}`}
                    disabled={isBusy}
                    onPress={() => setConfirmRemovalId(participant.id)}
                    style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                  >
                    <Text style={{ color: colors.danger, fontSize: typography.caption }}>
                      {isBusy ? '…' : isSelf ? 'Quitter' : 'Retirer'}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        )}
      </View>
      {confirmRemovalId && participants.find((participant) => participant.id === confirmRemovalId) ? (
        <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
          Confirmer le retrait de {participants.find((participant) => participant.id === confirmRemovalId)?.displayName} ?
        </Text>
      ) : null}
    </BottomSheet>
    <Modal
      visible={avatarPreviewVisible}
      transparent
      animationType="fade"
      presentationStyle="overFullScreen"
      onRequestClose={() => setAvatarPreviewVisible(false)}
    >
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, backgroundColor: '#000000E8' }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Fermer l’aperçu"
          onPress={() => setAvatarPreviewVisible(false)}
          style={{ position: 'absolute', top: spacing.xl, right: spacing.xl, minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
        >
          <AppIcon name="close" size={24} color="#FFFFFF" />
        </Pressable>
        {displayedAvatarUrl ? (
          <Image
            source={{ uri: displayedAvatarUrl }}
            cachePolicy="disk"
            contentFit="contain"
            transition={160}
            accessibilityLabel={`Aperçu de la photo du groupe ${groupTitle}`}
            style={{ width: '100%', maxWidth: 360, aspectRatio: 1, borderRadius: radii.pill }}
          />
        ) : (
          <Avatar name={groupTitle} initials={getInitials(groupTitle)} size={240} />
        )}
        <Text style={{ marginTop: spacing.lg, color: '#FFFFFF', fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
          {groupTitle}
        </Text>
        {canEditGroupInfo ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Modifier la photo du groupe"
            disabled={!canChangeAvatar}
            onPress={() => {
              setAvatarPreviewVisible(false);
              setAvatarOptionsVisible(true);
            }}
            style={{ minWidth: 48, minHeight: 48, marginTop: spacing.md, borderRadius: radii.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primary, opacity: canChangeAvatar ? 1 : 0.55 }}
          >
            <AppIcon name="cameraFilled" size={20} color={colors.onPrimary} />
          </Pressable>
        ) : null}
      </View>
    </Modal>
    {cropDraft ? (
      <GroupAvatarCropModal
        visible
        uri={cropDraft.uri}
        imageWidth={cropDraft.width}
        imageHeight={cropDraft.height}
        onCancel={cancelCrop}
        onConfirm={confirmCrop}
      />
    ) : null}
    </>
  );
}
