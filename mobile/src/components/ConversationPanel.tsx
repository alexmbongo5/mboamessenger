import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import Constants from 'expo-constants';
import * as DocumentPicker from 'expo-document-picker';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import type { ImagePickerAsset } from 'expo-image-picker';
import { File as ExpoFile } from 'expo-file-system';
import { Image } from 'expo-image';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { getThumbnailAsync } from 'expo-video-thumbnails';
import * as Sharing from 'expo-sharing';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated as RNAnimated,
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Keyboard as NativeKeyboard,
  Linking,
  Modal,
  Platform,
  PixelRatio,
  Pressable,
  ScrollView,
  Share,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewToken,
} from 'react-native';
import ReanimatedSwipeable from 'react-native-gesture-handler/ReanimatedSwipeable';
import { fetchSessionResource } from '../store/sessionLifecycle';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { KeyboardChatScrollView } from 'react-native-keyboard-controller';
import Animated, {
  FadeIn,
  FadeInDown,
  LinearTransition,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PostMediaCard, type MediaOrigin } from './posts/PostMediaCard';
import { PostMediaViewer } from './posts/PostMediaViewer';
import {
  ApiClientError,
  blocksApi,
  conversationApi,
  getApiErrorMessage,
  postsApi,
  reportsApi,
  type Conversation,
  type ConversationMessage,
  type ConversationSocketEvent,
  type Post,
  type ReportSubmission,
} from '../api/client';
import { AdinkraPattern } from './AdinkraPattern';
import { Avatar } from './Avatar';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { GroupManagementSheet } from './GroupManagementSheet';
import { Skeleton } from './Skeleton';
import { Toast } from './Toast';
import { EmojiPanel } from './EmojiPanel';
import { ChatInputBar } from './ChatInputBar';
import { AppIcon, type AppIconName } from './AppIcon';
import { Username } from './Username';
import { AppIconButton } from './AppIconButton';
import { SharedVideo } from './SharedVideo';
import { useAuthStore } from '../store/auth';
import { useSyncStore } from '../store/sync';
import { cancelQueuedUpload, wakeSync } from '../data/syncService';
import { realtimeSocketManager } from '../realtime/socketManager';
import { formatDaySeparator, formatLastSeen, formatLocalTime } from '../lib/dateTime';
import { useDateTimeRefresh } from '../lib/useDateTimeRefresh';
import {
  acknowledgeQueuedMessage,
  enqueueMessage,
  enqueueMessageDeletion,
  clearLocalConversationMessages,
  filterLocallyDeletedMessages,
  getLocalConversation,
  getLocalMessages,
  getOutbox,
  getCachedMedia,
  getCachedPosts,
  saveCachedPost,
  cacheMedia,
  getPendingImagePlaybackUri,
  getPendingVideoPlaybackUri,
  getPendingVideoSource,
  getPendingDocumentSource,
  persistPendingImage,
  getPendingImageSource,
  persistPendingVideo,
  removePendingVideo,
  persistPendingDocument,
  removePendingDocument,
  cacheLocalMedia,
  removePendingImage,
  releaseCachedMediaUri,
  getPendingAudioSource,
  getLocalPreference,
  enqueueReport,
  setLocalPreference,
  removeLocalMessage,
  markMessagesDeletedForAll,
  saveConversation,
  replaceLocalConversation,
  saveMessages,
  subscribeLocalChanges,
  queueConversationMutation,
  subscribeMessageDeletionFailures,
  undoMessageDeletion,
  getPendingAudioPlaybackUri,
  persistPendingAudio,
  removePendingAudio,
} from '../data/localDatabase';
import { getInitialOutgoingStatus } from '../data/messageDelivery';
import { GalleryPermissionError, saveConversationMedia } from '../data/gallerySaver';
import type { GallerySaveProgress } from '../data/gallerySaver.types';
import { replaceBlockedContactsCache, updateBlockedContactCache } from '../data/blockedContacts';
import { useTheme } from '../theme/ThemeProvider';
import { palette, radii, spacing, typography } from '../theme/tokens';
import { ChatKeyboardStickyView, ChatScreenLayout } from './ChatScreenLayout';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';

type ConversationPanelProps = {
  conversationId: string | undefined;
  split?: boolean;
  focusComposer?: boolean;
};

type InputMode = 'none' | 'keyboard' | 'emojis' | 'attachments';
type ConversationOptionsStep = 'closed' | 'menu' | 'clear' | 'block' | 'delete' | 'contact';
const reportReasons = [
  'spam',
  'harassment_threats',
  'inappropriate_sexual',
  'scam_fraud',
  'impersonation',
  'illegal_content',
  'other',
] as const satisfies readonly ReportSubmission['reason'][];

type TimelineRow =
  | { kind: 'message'; message: ConversationMessage; groupedWithNewer: boolean; groupedWithOlder: boolean }
  | { kind: 'system'; id: string; label: string; action?: 'changed' | 'removed'; actorName?: string; createdAt: string }
  | { kind: 'date'; id: string; label: string };
type GroupSystemEvent = {
  id: string;
  label: string;
  action?: 'changed' | 'removed';
  actorName?: string;
  createdAt: string;
};

function mergeGroupSystemEvents(
  current: GroupSystemEvent[],
  incoming: GroupSystemEvent[],
): GroupSystemEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()]
    .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id))
    .slice(-100);
}

function parseCachedGroupSystemEvents(value: unknown, conversationId: string): GroupSystemEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): GroupSystemEvent[] => {
    if (
      typeof item !== 'object' ||
      item === null ||
      !('id' in item) ||
      !('label' in item) ||
      !('createdAt' in item) ||
      typeof item.id !== 'string' ||
      !item.id.startsWith(`${conversationId}:`) ||
      typeof item.label !== 'string' ||
      typeof item.createdAt !== 'string'
    ) return [];
    const action = 'action' in item && (item.action === 'changed' || item.action === 'removed')
      ? item.action
      : undefined;
    const actorName = 'actorName' in item && typeof item.actorName === 'string'
      ? item.actorName
      : undefined;
    return [{ id: item.id, label: item.label, action, actorName, createdAt: item.createdAt }];
  });
}

function parseCachedGroupParticipantNames(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([userId, name]) => userId.length > 0 && typeof name === 'string' && name.length > 0,
    ),
  );
}

type ReactionEmoji = '❤️' | '😂' | '👍' | '🙏' | '😮' | '😢';
type PhotoTransform = { rotation: number; crop: boolean };

function previousCodePointStart(value: string, offset: number): number {
  const last = value.charCodeAt(offset - 1);
  return last >= 0xdc00 && last <= 0xdfff && offset > 1
    ? offset - 2
    : offset - 1;
}

function isEmojiExtension(codePoint: number): boolean {
  return (
    codePoint === 0xfe0e ||
    codePoint === 0xfe0f ||
    codePoint === 0x20e3 ||
    (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
    (codePoint >= 0xe0020 && codePoint <= 0xe007f) ||
    (codePoint >= 0x0300 && codePoint <= 0x036f)
  );
}

function deleteTextAtSelection(
  value: string,
  selection: { start: number; end: number },
): { value: string; caret: number } {
  const start = Math.min(selection.start, selection.end);
  const end = Math.max(selection.start, selection.end);
  if (start !== end) {
    return { value: `${value.slice(0, start)}${value.slice(end)}`, caret: start };
  }
  if (start === 0) return { value, caret: 0 };

  let clusterStart = previousCodePointStart(value, start);
  let codePoint = value.codePointAt(clusterStart) ?? 0;
  while (clusterStart > 0) {
    if (isEmojiExtension(codePoint)) {
      clusterStart = previousCodePointStart(value, clusterStart);
      codePoint = value.codePointAt(clusterStart) ?? 0;
      continue;
    }
    const previousStart = previousCodePointStart(value, clusterStart);
    if (value.codePointAt(previousStart) !== 0x200d) break;
    clusterStart = previousCodePointStart(value, previousStart);
    codePoint = value.codePointAt(clusterStart) ?? 0;
  }
  if (codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff && clusterStart > 0) {
    const previousStart = previousCodePointStart(value, clusterStart);
    const previousCodePoint = value.codePointAt(previousStart) ?? 0;
    if (previousCodePoint >= 0x1f1e6 && previousCodePoint <= 0x1f1ff) {
      clusterStart = previousStart;
    }
  }
  return {
    value: `${value.slice(0, clusterStart)}${value.slice(end)}`,
    caret: clusterStart,
  };
}

type VideoDraft = {
  asset: ImagePickerAsset;
  thumbnailUri: string;
  mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm';
  fileName: string;
  size: number;
  width: number;
  height: number;
  durationSeconds: number;
};
type DocumentDraft = {
  sourceUri: string;
  mimeType: string;
  fileName: string;
  size: number;
};
type ViewerMedia = {
  key: string;
  messageId: string;
  kind: 'image' | 'video';
  mediaId?: string;
  pendingUri?: string;
  thumbnailUri?: string;
  fileName?: string | null;
  mimeType?: string;
  size?: number;
  width: number;
  height: number;
  message: ConversationMessage;
};
type GallerySaveState = {
  item: ViewerMedia;
  status: 'saving' | 'saved' | 'already' | 'error';
  progress: number | null;
  permissionDenied?: boolean;
};
type ConversationDocument = {
  key: string;
  mediaId?: string;
  pendingUri?: string;
  fileName: string;
  mimeType: string;
  size: number;
};
const quickReactions: ReactionEmoji[] = ['❤️', '😂', '👍', '🙏', '😮', '😢'];
const messageDeleteWindowMs = 2 * 60 * 60 * 1000;

function presentDeletedMessage(message: ConversationMessage, deletedByUserId?: string): ConversationMessage {
  return {
    ...message,
    text: '',
    type: 'text',
    media: [],
    deletedForAll: true,
    deletedByUserId: deletedByUserId ?? message.deletedByUserId,
    listened: false,
    replyTo: null,
    storyPreview: null,
    reactions: [],
  };
}

const supportedDocuments: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};
const dangerousDocumentExtensions = new Set([
  'apk', 'app', 'bat', 'bin', 'cab', 'cmd', 'com', 'command', 'dll', 'dmg', 'exe', 'hta',
  'iso', 'jar', 'js', 'jse', 'lnk', 'msi', 'msp', 'pif', 'ps1', 'reg', 'scr', 'sh', 'vbs',
]);

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

function formatMediaSize(size: number): string {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} Ko`
    : `${(size / (1024 * 1024)).toFixed(1)} Mo`;
}

async function createVideoThumbnail(uri: string): Promise<{ uri: string; width: number; height: number }> {
  if (Platform.OS !== 'web') {
    const generated = await getThumbnailAsync(uri, { time: 0, quality: 0.7 });
    const maxDimension = 640;
    const scale = Math.min(1, maxDimension / Math.max(generated.width, generated.height));
    const actions: Parameters<typeof manipulateAsync>[1] = scale < 1
      ? [generated.width >= generated.height
          ? { resize: { width: Math.round(generated.width * scale) } }
          : { resize: { height: Math.round(generated.height * scale) } }]
      : [];
    try {
      return await manipulateAsync(generated.uri, actions, { compress: 0.65, format: SaveFormat.JPEG });
    } finally {
      const generatedFile = new ExpoFile(generated.uri);
      if (generatedFile.exists) generatedFile.delete();
    }
  }
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'metadata';
  video.src = uri;
  await new Promise<void>((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error('Impossible de lire la vidéo pour créer son aperçu.'));
  });
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext('2d');
  if (!context || !canvas.width || !canvas.height) throw new Error('Impossible de créer l’aperçu de cette vidéo.');
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Impossible d’encoder l’aperçu vidéo.')), 'image/jpeg', 0.65);
  });
  video.removeAttribute('src');
  video.load();
  return { uri: URL.createObjectURL(blob), width: canvas.width, height: canvas.height };
}

function ViewerVideo({ uri, posterUri, aspectRatio }: { uri: string; posterUri?: string; aspectRatio: number }) {
  return (
    <SharedVideo
      uri={uri}
      posterUri={posterUri}
      active
      autoPlay
      controls
      aspectRatio={aspectRatio}
      contentFit="contain"
      style={{ height: '75%', maxWidth: '100%' }}
    />
  );
}

function MediaViewer({
  visible,
  item,
  index,
  total,
  online,
  accessToken,
  onClose,
  onNavigate,
  onReply,
  onDelete,
  onSave,
  saving,
  canDelete,
}: {
  visible: boolean;
  item?: ViewerMedia;
  index: number;
  total: number;
  online: boolean;
  accessToken: string | null;
  onClose: () => void;
  onNavigate: (direction: number) => void;
  onReply: (message: ConversationMessage) => void;
  onDelete: (message: ConversationMessage) => void;
  onSave: (item: ViewerMedia) => void;
  saving: boolean;
  canDelete: boolean;
}) {
  const [source, setSource] = useState<string>();
  const [posterSource, setPosterSource] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const scale = useSharedValue(1);
  const animatedImageStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));

  useEffect(() => {
    let active = true;
    let temporaryUri: string | undefined;
    let temporaryPosterUri: string | undefined;
    setSource(undefined);
    setPosterSource(undefined);
    setError('');
    scale.value = 1;
    if (!visible || !item) return;
    setLoading(true);
    void (async () => {
      if (item.pendingUri) {
        if (item.kind === 'image') return getPendingImagePlaybackUri(item.pendingUri);
        const [playbackUri, poster] = await Promise.all([
          getPendingVideoPlaybackUri(item.pendingUri),
          item.thumbnailUri ? getPendingImagePlaybackUri(item.thumbnailUri) : Promise.resolve(undefined),
        ]);
        if (active) setPosterSource(poster);
        return playbackUri;
      }
      if (!item.mediaId) throw new Error('Ce média est indisponible.');
      if (item.kind === 'video') {
        if (!accessToken) throw new Error('Reconnecte-toi pour ouvrir cette vidéo.');
        const signed = await conversationApi.getMediaUrl(item.mediaId, accessToken);
        let poster = await getCachedMedia(`video-thumb:${item.mediaId}`);
        if (!poster && signed.thumbnailUrl) {
          poster = await cacheMedia(`video-thumb:${item.mediaId}`, signed.thumbnailUrl);
        }
        if (poster?.uri.startsWith('blob:')) temporaryPosterUri = poster.uri;
        if (active) setPosterSource(poster?.uri);
        return signed.mediaUrl;
      }
      let cached = await getCachedMedia(item.mediaId);
      if (!cached) {
        if (!online || !accessToken) throw new Error('Ce média n’est pas téléchargé. Reconnecte-toi pour l’ouvrir.');
        const signed = await conversationApi.getMediaUrl(item.mediaId, accessToken);
        cached = await cacheMedia(item.mediaId, signed.mediaUrl);
      }
      if (cached.uri.startsWith('blob:')) temporaryUri = cached.uri;
      return cached.uri;
    })().then((uri) => {
      if (active) setSource(uri);
      else if (temporaryUri) releaseCachedMediaUri(temporaryUri);
    }).catch((reason: unknown) => {
      console.warn('Impossible de charger le média dans la visionneuse.', reason);
      if (active) setError(getApiErrorMessage(reason, 'Impossible de charger ce média.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
      if (temporaryUri) releaseCachedMediaUri(temporaryUri);
      if (temporaryPosterUri) releaseCachedMediaUri(temporaryPosterUri);
    };
  }, [accessToken, item?.key, online, scale, visible]);

  const shareMedia = async () => {
    if (!source) return;
    try {
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(source);
      else if (Platform.OS === 'web') await Linking.openURL(source);
      else await Share.share({ message: source });
    } catch (reason) {
      console.warn('Impossible de partager le média.', reason);
      setError(getApiErrorMessage(reason, 'Impossible de partager ce média.'));
    }
  };

  const gestures = Gesture.Simultaneous(
    Gesture.Pan().onEnd((event) => {
      if (Math.abs(event.translationX) > 70) runOnJS(onNavigate)(event.translationX < 0 ? 1 : -1);
      else if (event.translationY > 90) runOnJS(onClose)();
    }),
    Gesture.Pinch().onUpdate((event) => {
      scale.value = Math.max(1, Math.min(4, event.scale));
    }).onEnd(() => {
      if (scale.value < 1.05) scale.value = withSpring(1);
    }),
    Gesture.Tap().numberOfTaps(2).onEnd(() => {
      scale.value = withSpring(scale.value > 1.1 ? 1 : 2);
    }),
  );

  if (!item) return null;
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#000000F5', justifyContent: 'space-between' }}>
        <View style={{ minHeight: 64, paddingTop: spacing.md, paddingHorizontal: spacing.lg, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: '#FFFFFF', fontSize: typography.secondary }}>{index + 1} / {total}</Text>
          <AppIconButton name="close" label="Fermer la visionneuse" onPress={onClose} color="#FFFFFF" />
        </View>
        <GestureDetector gesture={gestures}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            {loading ? <ActivityIndicator color="#FFFFFF" size="large" /> : source ? (
              item.kind === 'video'
                ? <ViewerVideo uri={source} posterUri={posterSource} aspectRatio={item.width > 0 && item.height > 0 ? item.width / item.height : 16 / 9} />
                : <Animated.Image source={{ uri: source }} resizeMode="contain" accessibilityLabel={item.message.text || 'Photo dans la discussion'} style={[{ width: '100%', height: '100%' }, animatedImageStyle]} />
            ) : <Text accessibilityRole="alert" style={{ color: '#FFFFFF', padding: spacing.lg, textAlign: 'center' }}>{error || 'Média indisponible.'}</Text>}
          </View>
        </GestureDetector>
        <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.sm }}>
          {item.message.text ? <Text numberOfLines={3} style={{ color: '#FFFFFF', textAlign: 'center' }}>{item.message.text}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={{ color: '#FF9B9B', textAlign: 'center', fontSize: typography.caption }}>{error}</Text> : null}
          <View style={{ flexDirection: 'row', justifyContent: 'space-around', alignItems: 'center' }}>
            <Pressable accessibilityRole="button" accessibilityLabel="Partager le média" onPress={() => void shareMedia()}>
              <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>Partager</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={i18n.t('chats:gallery.save')}
              accessibilityState={{ busy: saving, disabled: saving }}
              disabled={saving}
              onPress={() => onSave(item)}
              style={{ minWidth: 48, minHeight: 48, paddingHorizontal: spacing.xs, alignItems: 'center', justifyContent: 'center', gap: 3 }}
            >
              <AppIcon name="download" size={18} color="#FFFFFF" />
              <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{i18n.t('chats:gallery.save')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Répondre au message du média" onPress={() => onReply(item.message)}>
              <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>Répondre</Text>
            </Pressable>
            {canDelete ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Supprimer le message du média" onPress={() => onDelete(item.message)}>
                <Text style={{ color: '#FF9B9B', fontSize: typography.caption }}>Supprimer</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}

function GallerySaveModal({
  state,
  onRetry,
  onClose,
  onOpenSettings,
}: {
  state?: GallerySaveState;
  onRetry: () => void;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { colors } = useTheme();
  if (!state) return null;

  const percent = state.progress === null ? null : Math.round(state.progress * 100);
  const message = state.status === 'saved'
    ? i18n.t('chats:gallery.saved')
    : state.status === 'already'
      ? i18n.t('chats:gallery.alreadySaved')
      : state.status === 'error'
        ? i18n.t(state.permissionDenied ? 'chats:gallery.permissionMessage' : 'chats:gallery.error')
        : percent === null
          ? i18n.t('chats:gallery.saving')
          : i18n.t('chats:gallery.downloadProgress', { percent });

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (state.status !== 'saving') onClose();
      }}
    >
      <View style={{ flex: 1, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center', padding: spacing.lg }}>
        <View style={{ width: '100%', maxWidth: 360, borderRadius: radii.lg, padding: spacing.lg, gap: spacing.md, backgroundColor: colors.background }}>
          <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
            {state.status === 'error'
              ? i18n.t('chats:gallery.errorTitle')
              : i18n.t('chats:gallery.save')}
          </Text>
          {state.status === 'saving' ? (
            <View style={{ alignItems: 'center', gap: spacing.sm }}>
              <ActivityIndicator color={colors.primary} size="large" />
              {percent !== null ? (
                <View
                  accessibilityRole="progressbar"
                  accessibilityValue={{ min: 0, max: 100, now: percent }}
                  style={{ width: '100%', height: 8, overflow: 'hidden', borderRadius: radii.pill, backgroundColor: colors.raised }}
                >
                  <View style={{ width: `${percent}%`, height: '100%', backgroundColor: colors.primary }} />
                </View>
              ) : null}
            </View>
          ) : null}
          <Text
            accessibilityRole={state.status === 'error' ? 'alert' : undefined}
            style={{ color: state.status === 'error' ? colors.danger : colors.text, textAlign: 'center' }}
          >
            {message}
          </Text>
          {state.status === 'error' ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={i18n.t('chats:gallery.retry')}
                onPress={onRetry}
                style={{ minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: radii.md, backgroundColor: colors.primary }}
              >
                <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_600SemiBold' }}>{i18n.t('chats:gallery.retry')}</Text>
              </Pressable>
              {state.permissionDenied ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={i18n.t('chats:gallery.openSettings')}
                  onPress={onOpenSettings}
                  style={{ minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>{i18n.t('chats:gallery.openSettings')}</Text>
                </Pressable>
              ) : null}
            </>
          ) : state.status !== 'saving' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={i18n.t('chats:gallery.close')}
              onPress={onClose}
              style={{ minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>{i18n.t('chats:gallery.close')}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

function MediaGridTile({ item, onPress }: { item: ViewerMedia; onPress: () => void }) {
  const { colors } = useTheme();
  const [uri, setUri] = useState<string>();
  useEffect(() => {
    let active = true;
    let temporaryUri: string | undefined;
    setUri(undefined);
    void (async () => {
      if (item.pendingUri && item.kind === 'image') return getPendingImagePlaybackUri(item.pendingUri);
      if (item.pendingUri && item.thumbnailUri) return getPendingImagePlaybackUri(item.thumbnailUri);
      const cached = item.kind === 'video' && item.mediaId
        ? await getCachedMedia(`video-thumb:${item.mediaId}`) ?? await getCachedMedia(item.mediaId)
        : await getCachedMedia(item.mediaId ?? '');
      if (cached?.uri.startsWith('blob:')) temporaryUri = cached.uri;
      return cached?.uri;
    })().then((cachedUri) => {
      if (active) setUri(cachedUri);
      else if (temporaryUri) releaseCachedMediaUri(temporaryUri);
    }).catch((error: unknown) => console.warn('Impossible d’afficher la miniature locale.', error));
    return () => {
      active = false;
      if (temporaryUri) releaseCachedMediaUri(temporaryUri);
    };
  }, [item.key, item.mediaId, item.pendingUri, item.thumbnailUri, item.kind]);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Ouvrir ${item.kind === 'video' ? 'la vidéo' : 'la photo'}`} onPress={onPress} style={{ width: '32%', aspectRatio: 1, borderRadius: radii.sm, overflow: 'hidden', backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' }}>
      {uri ? <Image source={{ uri }} contentFit="cover" style={{ width: '100%', height: '100%' }} /> : <AppIcon name={item.kind === 'video' ? 'play' : 'photo'} color={colors.mutedText} />}
      {item.kind === 'video' ? <AppIcon name="play" size={14} color="#FFFFFF" /> : null}
    </Pressable>
  );
}
function formatMessageTime(value: string): string {
  return formatLocalTime(value, i18n.resolvedLanguage ?? i18n.language);
}

function formatAudioTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function makeWaveform(samples: number[]): number[] {
  if (!samples.length) return Array.from({ length: 40 }, () => 0.16);
  return Array.from({ length: 40 }, (_, index) => {
    const start = Math.floor(index * samples.length / 40);
    const end = Math.max(start + 1, Math.floor((index + 1) * samples.length / 40));
    const values = samples.slice(start, end);
    return Math.max(0.12, Math.min(1, values.reduce((sum, value) => sum + value, 0) / values.length));
  });
}

function dateLabel(value: string): string {
  return formatDaySeparator(value, i18n.resolvedLanguage ?? i18n.language, {
    today: i18n.t('common:time.today'),
    yesterday: i18n.t('common:time.yesterday'),
  });
}

function mergeMessages(
  current: ConversationMessage[],
  incoming: ConversationMessage[],
): ConversationMessage[] {
  const messages = new Map(current.map((message) => [message.id, message]));
  const pendingByClientId = new Map(
    current.filter((message) => message.status === 'sending' || message.status === 'failed')
      .map((message) => [message.id, message]),
  );
  for (const message of incoming) {
    const pending = pendingByClientId.get(message.id);
    if (pending) messages.delete(pending.id);
    const previous = messages.get(message.id);
    const rank = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
    messages.set(
      message.id,
      previous && rank[previous.status] > rank[message.status]
        ? { ...message, status: previous.status }
        : message,
    );
  }
  return [...messages.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

function makeTimeline(
  messages: ConversationMessage[],
  currentUserId?: string,
  systemEvents: GroupSystemEvent[] = [],
): TimelineRow[] {
  const chronological = [
    ...messages.map((message) => ({ kind: 'message' as const, message, createdAt: message.createdAt, id: message.id })),
    ...systemEvents.map((event) => ({ kind: 'system' as const, ...event })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const rows: TimelineRow[] = [];
  for (let index = chronological.length - 1; index >= 0; index -= 1) {
    const entry = chronological[index];
    const newer = chronological[index + 1];
    const older = chronological[index - 1];
    if (entry.kind === 'message') {
      rows.push({
        kind: 'message',
        message: entry.message,
        groupedWithNewer:
          Boolean(newer?.kind === 'message') &&
          newer.kind === 'message' &&
          newer.message.senderId === entry.message.senderId &&
          new Date(newer.createdAt).getTime() - new Date(entry.createdAt).getTime() < 5 * 60_000,
        groupedWithOlder:
          Boolean(older?.kind === 'message') &&
          older.kind === 'message' &&
          older.message.senderId === entry.message.senderId &&
          new Date(entry.createdAt).getTime() - new Date(older.createdAt).getTime() < 5 * 60_000,
      });
    } else {
      rows.push({
        kind: 'system',
        id: entry.id,
        label: entry.label,
        action: entry.action,
        actorName: entry.actorName,
        createdAt: entry.createdAt,
      });
    }
    if (!older || dateLabel(older.createdAt) !== dateLabel(entry.createdAt)) {
      rows.push({ kind: 'date', id: `date-${entry.id}`, label: dateLabel(entry.createdAt) });
    }
  }
  if (!chronological.length && currentUserId) return [];
  return rows;
}

function Receipt({ status, sent }: { status: ConversationMessage['status']; sent: boolean }) {
  const { colors } = useTheme();
  const icon = status === 'sending'
    ? 'clock'
    : status === 'failed'
      ? 'warning'
      : status === 'sent'
        ? 'check'
        : 'checks';
  return (
    <AppIcon
      name={icon}
      size={14}
      color={status === 'failed' ? colors.danger : status === 'read' ? colors.primary : sent ? colors.mutedText : colors.mutedText}
      accessibilityLabel={
        status === 'sending' ? 'Envoi en cours'
          : status === 'failed' ? 'Échec de l’envoi'
            : status === 'sent' ? 'Envoyé'
              : status === 'delivered' ? 'Livré'
                : 'Lu'
      }
    />
  );
}

function AttachmentAction({
  icon,
  label,
  color,
  delay,
  onPress,
}: {
  icon: AppIconName;
  label: string;
  color: string;
  delay: number;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Animated.View
      entering={FadeInDown.delay(delay).duration(200)}
      style={{ width: '48%', alignItems: 'center', gap: spacing.xs }}
    >
      <AppIconButton
        name={icon}
        label={label}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
            console.warn('Retour haptique indisponible.', error);
          });
          onPress();
        }}
        color="#FFFFFF"
        containerStyle={{ width: 56, height: 56, borderRadius: radii.pill, backgroundColor: color }}
      />
      <Text style={{ color: colors.text, fontFamily: 'Inter_500Medium', fontSize: typography.caption }}>
        {label}
      </Text>
    </Animated.View>
  );
}

function VideoMessageBubble({
  message,
  onOpenMedia,
}: {
  message: ConversationMessage;
  onOpenMedia: (messageId: string, mediaKey: string) => void;
}) {
  const { colors } = useTheme();
  const accessToken = useAuthStore((state) => state.accessToken);
  const online = useSyncStore((state) => state.isOnline);
  const pending = message.pendingVideo;
  const media = message.media?.find((item) => item.type === 'video');
  const [thumbnailUri, setThumbnailUri] = useState<string>();

  useEffect(() => {
    let active = true;
    let cachedObjectUrl: string | undefined;
    setThumbnailUri(undefined);
    if (pending?.thumbnailUri) {
      void getPendingImagePlaybackUri(pending.thumbnailUri).then((uri) => {
        if (active) setThumbnailUri(uri);
      }).catch((reason: unknown) => {
        console.warn('Impossible d’afficher l’aperçu de la vidéo en attente.', reason);
      });
    } else if (media) {
      void (async () => {
        let cached = await getCachedMedia(`video-thumb:${media.id}`);
        if (!cached && accessToken && online) {
          const signed = await conversationApi.getMediaUrl(media.id, accessToken);
          if (signed.thumbnailUrl) {
            cached = await cacheMedia(`video-thumb:${media.id}`, signed.thumbnailUrl);
          }
        }
        if (!active || !cached) {
          if (cached?.uri.startsWith('blob:')) releaseCachedMediaUri(cached.uri);
          return;
        }
        cachedObjectUrl = cached.uri.startsWith('blob:') ? cached.uri : undefined;
        setThumbnailUri(cached.uri);
      })().catch((reason: unknown) => {
        console.warn('Impossible de lire la miniature vidéo locale.', reason);
      });
    }
    return () => {
      active = false;
      if (cachedObjectUrl) releaseCachedMediaUri(cachedObjectUrl);
    };
  }, [accessToken, media?.id, online, pending?.thumbnailUri]);

  const duration = pending?.durationSeconds ?? media?.durationSeconds ?? 0;
  const size = pending?.size ?? media?.size ?? 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Lire la vidéo, ${formatAudioTime(duration)}, ${formatMediaSize(size)}`}
      onPress={() => onOpenMedia(message.id, pending?.uri ?? media?.id ?? '')}
      style={{
        width: 238,
        height: 158,
        maxWidth: '100%',
        overflow: 'hidden',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: radii.md,
        backgroundColor: colors.raised,
      }}
    >
      {thumbnailUri ? (
        <Image source={{ uri: thumbnailUri }} contentFit="cover" style={{ width: '100%', height: '100%' }} />
      ) : (
        <AppIcon name="videoCall" size={38} color={colors.mutedText} accessibilityLabel="Aperçu vidéo indisponible" />
      )}
      <View style={{ position: 'absolute', width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: '#00000099' }}>
        <AppIcon name="play" size={22} color="#FFFFFF" />
      </View>
      <View style={{ position: 'absolute', right: spacing.sm, bottom: spacing.sm, paddingHorizontal: spacing.xs, borderRadius: radii.sm, backgroundColor: '#000000AA' }}>
        <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{formatAudioTime(duration)} · {formatMediaSize(size)}</Text>
      </View>
      {!thumbnailUri && !pending && !online ? (
        <Text style={{ position: 'absolute', bottom: spacing.xl, color: '#FFFFFF', fontSize: typography.caption }}>Aperçu non téléchargé</Text>
      ) : null}
    </Pressable>
  );
}

function DocumentMessageBubble({ message }: { message: ConversationMessage }) {
  const { colors } = useTheme();
  const accessToken = useAuthStore((state) => state.accessToken);
  const online = useSyncStore((state) => state.isOnline);
  const pending = message.pendingDocument;
  const media = message.media?.find((item) => item.type === 'document');
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const objectUrls = useRef(new Set<string>());
  useEffect(() => () => {
    for (const uri of objectUrls.current) releaseCachedMediaUri(uri);
    objectUrls.current.clear();
  }, []);
  const fileName = pending?.fileName ?? media?.fileName ?? 'Document';
  const mimeType = pending?.mimeType ?? media?.mimeType ?? 'application/octet-stream';
  const size = pending?.size ?? media?.size ?? 0;
  const extension = fileName.split('.').pop()?.toLowerCase();
  const icon = extension === 'pdf'
    ? { label: 'PDF', color: '#D64545' }
    : ['doc', 'docx'].includes(extension ?? '')
      ? { label: 'W', color: '#3478C8' }
      : ['xls', 'xlsx', 'csv'].includes(extension ?? '')
        ? { label: 'X', color: '#228B58' }
        : ['ppt', 'pptx'].includes(extension ?? '')
          ? { label: 'P', color: '#D87532' }
          : extension === 'zip'
            ? { label: 'ZIP', color: '#8059B8' }
            : { label: 'TXT', color: colors.primary };

  const openDocument = async () => {
    if (!media || !accessToken) {
      setError('Le document sera disponible après son envoi.');
      return;
    }
    setOpening(true);
    setError('');
    try {
      const key = `document:${media.id}`;
      let cached = await getCachedMedia(key);
      if (!cached) {
        if (!online) throw new Error('Ce document n’est pas encore téléchargé. Reconnecte-toi pour l’ouvrir.');
        const signed = await conversationApi.getMediaUrl(media.id, accessToken);
        cached = await cacheMedia(key, signed.mediaUrl, fileName);
      }
      if (cached.uri.startsWith('blob:')) objectUrls.current.add(cached.uri);
      if (!await Sharing.isAvailableAsync()) {
        if (Platform.OS === 'web') {
          await Linking.openURL(cached.uri);
          return;
        }
        throw new Error('Aucune application disponible pour ouvrir ou partager ce document.');
      }
      await Sharing.shareAsync(cached.uri, { mimeType, dialogTitle: fileName });
    } catch (reason) {
      console.warn('Impossible de télécharger ou ouvrir le document.', reason);
      setError(getApiErrorMessage(reason, 'Impossible d’ouvrir ce document.'));
    } finally {
      setOpening(false);
    }
  };

  return (
    <View style={{ gap: spacing.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${fileName}, ${formatMediaSize(size)}, ${opening ? 'ouverture en cours' : 'télécharger et ouvrir'}`}
        onPress={() => void openDocument()}
        style={{
          width: 258,
          maxWidth: '100%',
          minHeight: 74,
          flexDirection: 'row',
          alignItems: 'center',
          gap: spacing.sm,
          padding: spacing.sm,
          borderRadius: radii.md,
          backgroundColor: colors.raised,
        }}
      >
        <View style={{ width: 48, height: 52, alignItems: 'center', justifyContent: 'center', borderRadius: radii.sm, backgroundColor: `${icon.color}20` }}>
          <Text style={{ color: icon.color, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{icon.label}</Text>
        </View>
        <View style={{ flex: 1, gap: 3 }}>
          <Text numberOfLines={1} style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>{fileName}</Text>
          <Text numberOfLines={1} style={{ color: colors.mutedText, fontSize: typography.caption }}>
            {formatMediaSize(size)} · {mimeType.split('/').pop()?.toUpperCase() ?? 'FICHIER'}
          </Text>
        </View>
        {opening ? <ActivityIndicator color={colors.primary} /> : <Text style={{ color: colors.primary, fontSize: 18 }}>↓</Text>}
      </Pressable>
      {error ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.caption }}>{error}</Text> : null}
    </View>
  );
}

function SharedPostPreview({ postId }: { postId: string }) {
  const { colors } = useTheme();
  const { t } = useTranslation('posts');
  const user = useAuthStore((state) => state.user);
  const accessToken = useAuthStore((state) => state.accessToken);
  const lastSyncedAt = useSyncStore((state) => state.lastSyncedAt);
  const isOnline = useSyncStore((state) => state.isOnline);
  const [post, setPost] = useState<Post | null>(null);
  const [mediaUri, setMediaUri] = useState<string>();
  const [mediaUris, setMediaUris] = useState<Record<string, string>>({});
  const [mediaViewer, setMediaViewer] = useState<{ index: number; origin: MediaOrigin } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!accessToken) return;
    let active = true;
    setLoading(true);
    if (isOnline === false && user?.id) {
      void getCachedPosts(user.id).then(async (cachedPosts) => {
        const cachedPost = cachedPosts.find((candidate) => candidate.id === postId) ?? null;
        if (!active) return;
        setPost(cachedPost);
        const media = cachedPost?.media[0];
        if (media) {
          const cached = await getCachedMedia(`post:${cachedPost.id}:${media.id}`);
          if (active) {
            setMediaUri(cached?.uri);
            if (cached) setMediaUris({ [`post:${cachedPost.id}:${media.id}`]: cached.uri });
          }
        }
      }).finally(() => { if (active) setLoading(false); });
      return () => { active = false; };
    }
    void postsApi.getById(postId, accessToken).then((result) => {
      if (active) {
        setPost(result.post);
        if (user?.id) void saveCachedPost(user.id, result.post);
        for (const media of result.post.media) {
          const key = `post:${result.post.id}:${media.id}`;
          void cacheMedia(key, media.url, `${media.id}.${media.type === 'video' ? 'mp4' : 'jpg'}`)
            .then((cached) => {
              if (active) {
                setMediaUris((current) => ({ ...current, [key]: cached.uri }));
                if (media.type === 'image') setMediaUri(cached.uri);
              }
            })
            .catch((error: unknown) => console.warn('Shared post media could not be cached.', error));
          if (media.thumbnailUrl) {
            void cacheMedia(`${key}:thumb`, media.thumbnailUrl, `${media.id}-thumb.jpg`)
              .then((cached) => {
                if (active) {
                  setMediaUris((current) => ({ ...current, [`${key}:thumb`]: cached.uri }));
                  if (media.type === 'video') setMediaUri(cached.uri);
                }
              })
              .catch((error: unknown) => console.warn('Shared post thumbnail could not be cached.', error));
          }
        }
      }
    }).catch(() => {
      if (active) setPost(null);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [accessToken, isOnline, lastSyncedAt, postId, user?.id]);

  useEffect(() => {
    if (!user?.id || !accessToken || !post) return;
    return realtimeSocketManager.subscribeInbox(user.id, accessToken, (event) => {
      if (event.type === 'blocks_updated' && event.data.userId === user.id
        && event.data.action === 'blocked' && event.data.blockedUserId === post.authorId) {
        setPost(null);
      }
    });
  }, [accessToken, post, user?.id]);

  useEffect(() => () => {
    if (mediaUri?.startsWith('blob:')) releaseCachedMediaUri(mediaUri);
  }, [mediaUri]);

  if (!post && !loading) return null;
  const media = post?.media[0];
  return (
    <View style={{ marginBottom: spacing.sm, borderLeftWidth: 3, borderLeftColor: colors.accent, backgroundColor: colors.raised, borderRadius: radii.sm, overflow: 'hidden' }}>
      {post && media ? (
        <PostMediaCard
          postId={post.id}
          media={post.media}
          mediaUris={mediaUris}
          activeVideoId={null}
          authorName={post.displayName}
          authorAvatarUrl={post.avatarUrl}
          caption={post.caption}
          body={post.body}
          likeCount={post.likeCount}
          commentCount={post.commentCount}
          isLiked={post.isLiked}
          onOpen={(index, origin) => setMediaViewer({ index, origin })}
        />
      ) : null}
      <View style={{ padding: spacing.sm, gap: spacing.xs }}>
        <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>{post?.displayName ?? (loading ? t('title') : '')}</Text>
        {post?.caption ? <Text numberOfLines={2} style={{ color: colors.secondaryText, fontSize: typography.caption }}>{post.caption}</Text> : null}
        {post?.body ? <Text numberOfLines={3} style={{ color: colors.text, fontSize: typography.secondary }}>{post.body}</Text> : null}
        {!media && !post?.body && !post?.caption && !loading ? <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{t('title')}</Text> : null}
      </View>
      {post && mediaViewer ? (
        <PostMediaViewer
          post={post}
          media={post.media}
          initialIndex={mediaViewer.index}
          origin={mediaViewer.origin}
          mediaUris={mediaUris}
          isOnline={isOnline !== false}
          accessToken={accessToken}
          onClose={() => setMediaViewer(null)}
          onLike={() => undefined}
          onComments={() => undefined}
          onShare={() => undefined}
        />
      ) : null}
    </View>
  );
}

function MessageBubble({
  message,
  mine,
  groupedWithNewer,
  groupedWithOlder,
  selected,
  selectionMode,
  senderName,
  senderIsVerified,
  deletedLabel,
  onReply,
  onLongPress,
  onContextMenu,
  onSelect,
  onRetry,
  onDelete,
  avatarUri,
  audioPlaying,
  audioProgress,
  audioPosition,
  playbackRate,
  onAudioPress,
  onPlaybackRatePress,
  uploadProgress,
  onCancelUpload,
  onOpenMedia,
}: {
  message: ConversationMessage;
  mine: boolean;
  groupedWithNewer: boolean;
  groupedWithOlder: boolean;
  selected: boolean;
  selectionMode: boolean;
  senderName: string;
  senderIsVerified: boolean;
  deletedLabel: string;
  onReply: () => void;
  onLongPress: () => void;
  onContextMenu: () => void;
  onSelect: () => void;
  onRetry: () => void;
  onDelete: () => void;
  avatarUri?: string | null;
  audioPlaying: boolean;
  audioProgress: number;
  audioPosition: number;
  playbackRate: number;
  onAudioPress: () => void;
  onPlaybackRatePress: () => void;
  uploadProgress: number | null;
  onCancelUpload: () => void;
  onOpenMedia: (messageId: string, mediaKey: string) => void;
}) {
  const { colors } = useTheme();
  const textSize = useAuthStore((state) => state.textSize);
  const panX = useRef(new RNAnimated.Value(0)).current;
  const replySwipe = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleColor = mine ? colors.sentBubble : colors.receivedBubble;
  const messageFontSize = typography.body * (textSize === 'small' ? 0.88 : textSize === 'large' ? 1.18 : 1);
  const trimmedText = message.text.trim();
  const isEmojiOnly = Boolean(trimmedText) &&
    /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\p{Emoji_Component}|\u200d|\ufe0f|\u20e3|\s)+$/u.test(trimmedText) &&
    /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\u20e3]/u.test(trimmedText);
  const messageContentFontSize = isEmojiOnly
    ? Math.min(56, messageFontSize * 2.6)
    : messageFontSize;
  const isAudio = message.type === 'audio' || Boolean(message.pendingAudio);
  const accessToken = useAuthStore((state) => state.accessToken);
  const online = useSyncStore((state) => state.isOnline);
  const parts = message.text.split(/(https?:\/\/[^\s]+)/g);
  const audioMedia = message.media?.find((media) => media.type === 'audio');
  const imageMedia = message.media?.filter((media) => media.type === 'image') ?? [];
  const pendingImages = message.pendingImages ?? [];
  const photoEntries = pendingImages.length
    ? pendingImages.map((image) => ({
        id: image.uri,
        uri: image.uri,
        width: image.width,
        height: image.height,
        size: image.size,
      }))
    : imageMedia.map((image) => ({
        id: image.id,
        uri: undefined,
        width: image.width ?? 0,
        height: image.height ?? 0,
        size: image.size,
      }));
  const photoKey = photoEntries.map((image) => image.id).join('|');
  const isImageMessage = message.type === 'image' || message.type === 'album' || photoEntries.length > 0;
  const isVideoMessage = message.type === 'video' || Boolean(message.pendingVideo);
  const isDocumentMessage = message.type === 'document' || Boolean(message.pendingDocument);
  const waveform = message.pendingAudio?.waveform ?? audioMedia?.waveform ?? [];
  const audioDuration = message.pendingAudio?.durationSeconds ?? audioMedia?.durationSeconds ?? 0;
  const [photoSources, setPhotoSources] = useState<Record<string, string>>({});
  const [photoLoading, setPhotoLoading] = useState(false);
  const [photoLoadFailed, setPhotoLoadFailed] = useState(false);
  const [photoReloadKey, setPhotoReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    const temporaryUris: string[] = [];
    setPhotoSources({});
    setPhotoLoadFailed(false);
    if (!photoEntries.length) return;
    setPhotoLoading(true);
    void Promise.all(photoEntries.map(async (image) => {
      try {
        if (image.uri) {
          return { id: image.id, uri: await getPendingImagePlaybackUri(image.uri), temporary: false };
        }
        const cached = await getCachedMedia(image.id);
        if (cached) return { id: image.id, uri: cached.uri, temporary: true };
        if (!accessToken || !online) return null;
        const signedUrl = await conversationApi.getMediaUrl(image.id, accessToken);
        const downloaded = await cacheMedia(image.id, signedUrl.mediaUrl);
        return { id: image.id, uri: downloaded.uri, temporary: true };
      } catch (error) {
        console.warn('Impossible de charger une photo du message.', error);
        return null;
      }
    })).then((results) => {
      if (!active) {
        for (const result of results) if (result?.temporary) releaseCachedMediaUri(result.uri);
        return;
      }
      const sources: Record<string, string> = {};
      for (const result of results) {
        if (!result) continue;
        sources[result.id] = result.uri;
        if (result.temporary) temporaryUris.push(result.uri);
      }
      setPhotoSources(sources);
      setPhotoLoadFailed(results.some((result) => !result));
    }).catch((error: unknown) => {
      console.warn('Impossible de charger les photos du message.', error);
      if (active) setPhotoLoadFailed(true);
    }).finally(() => {
      if (active) setPhotoLoading(false);
    });
    return () => {
      active = false;
      for (const uri of temporaryUris) releaseCachedMediaUri(uri);
    };
  }, [accessToken, online, photoKey, photoReloadKey]);

  const openLink = (url: string) => {
    void Linking.openURL(url).catch((error: unknown) => {
      console.warn('Impossible d’ouvrir le lien du message.', error);
    });
  };

  return (
    <Animated.View
      entering={FadeInDown.duration(140)}
      layout={LinearTransition.springify().damping(22)}
      style={{
        alignSelf: mine ? 'flex-end' : 'flex-start',
        maxWidth: '88%',
        marginTop: groupedWithNewer ? 2 : spacing.sm,
        marginBottom: groupedWithOlder ? 1 : 5,
      }}
    >
      <ReanimatedSwipeable
        friction={2}
        leftThreshold={46}
        rightThreshold={46}
        overshootLeft={false}
        overshootRight={false}
        onSwipeableOpen={(direction) => {
          if (direction === 'left') onReply();
        }}
        renderLeftActions={() => (
          <View style={{ width: 52, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: colors.primary, fontSize: 20 }}>↩</Text>
          </View>
        )}
      >
        <Pressable
          {...(Platform.OS === 'web' ? {
            onContextMenu: (event: { preventDefault: () => void }) => {
              event.preventDefault();
              onContextMenu();
            },
          } : {})}
          accessibilityRole={selectionMode ? 'button' : 'text'}
          accessibilityState={{ selected }}
          accessibilityHint={selectionMode ? 'Touchez pour ajouter ou retirer ce message de la sélection.' : 'Maintenez pour afficher les actions du message.'}
          accessibilityLabel={message.deletedForAll
            ? deletedLabel
            : isAudio
            ? `${mine ? 'Vocal envoyé' : `Vocal de ${senderName}`}, ${formatAudioTime(audioDuration)}, ${message.listened ? 'écouté' : 'non écouté'}`
            : isImageMessage
              ? `${photoEntries.length} photo${photoEntries.length > 1 ? 's' : ''}${message.text ? `, légende : ${message.text}` : ''}`
            : isVideoMessage
              ? `Vidéo${message.text ? `, légende : ${message.text}` : ''}`
              : isDocumentMessage
                ? `Document${message.text ? `, légende : ${message.text}` : ''}`
                : `${mine ? 'Envoyé' : senderName}, ${message.text}, ${formatMessageTime(message.createdAt)}, ${message.status}`}
          onPress={selectionMode ? onSelect : undefined}
          onLongPress={message.deletedForAll ? undefined : onLongPress}
          delayLongPress={360}
          style={{
            paddingHorizontal: spacing.md,
            paddingTop: spacing.md,
            paddingBottom: spacing.sm,
            borderRadius: radii.lg,
            borderTopRightRadius: mine && groupedWithNewer ? radii.sm : radii.lg,
            borderBottomRightRadius: mine ? (groupedWithOlder ? radii.sm : radii.sm) : radii.lg,
            borderTopLeftRadius: !mine && groupedWithNewer ? radii.sm : radii.lg,
            borderBottomLeftRadius: mine ? radii.lg : (groupedWithOlder ? radii.sm : radii.sm),
            backgroundColor: bubbleColor,
            borderWidth: selected ? 2 : 1,
            borderColor: selected ? colors.primary : colors.border,
            opacity: message.status === 'failed' ? 0.7 : 1,
          }}
        >
          {message.deletedForAll ? (
            <View style={{ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
              <AppIcon name="close" size={16} color={colors.mutedText} />
              <Text style={{ color: colors.mutedText, fontFamily: 'Inter_400Regular', fontStyle: 'italic', fontSize: typography.secondary }}>
                {deletedLabel}
              </Text>
            </View>
          ) : (
            <>
          {message.replyTo ? (
            <View
              style={{
                borderLeftWidth: 3,
                borderLeftColor: colors.primary,
                backgroundColor: colors.raised,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.sm,
                paddingVertical: 6,
                marginBottom: spacing.sm,
              }}
            >
              <Username
                name={message.replyTo.senderId === message.senderId ? 'Toi' : senderName}
                isVerified={message.replyTo.senderId !== message.senderId && senderIsVerified}
                fontSize={typography.caption}
                textStyle={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}
              />
              <Text numberOfLines={2} style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                {message.replyTo.deletedForAll ? 'Message supprimé' : message.replyTo.text}
              </Text>
            </View>
          ) : null}
          {message.storyPreview ? (
            <View
              accessibilityLabel={`Réponse à une story ${message.storyPreview.type === 'photo' ? 'photo' : message.storyPreview.type === 'video' ? 'vidéo' : 'texte'}`}
              style={{
                minWidth: 150,
                borderLeftWidth: 3,
                borderLeftColor: colors.accent,
                backgroundColor: colors.raised,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.sm,
                paddingVertical: spacing.xs,
                marginBottom: spacing.sm,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                <AppIcon name={message.storyPreview.type === 'photo' ? 'photo' : message.storyPreview.type === 'video' ? 'videoCall' : 'document'} size={14} color={colors.secondaryText} />
                <Text style={{ color: colors.secondaryText, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                  {message.storyPreview.type === 'photo' ? 'Story photo' : message.storyPreview.type === 'video' ? 'Story vidéo' : 'Story texte'}
                </Text>
              </View>
              <Text numberOfLines={2} style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                {message.storyPreview.text ?? message.storyPreview.caption ?? 'Story'}
              </Text>
            </View>
          ) : null}
          {message.sharedPostId ? <SharedPostPreview postId={message.sharedPostId} /> : null}
          {isVideoMessage ? (
            <View style={{ gap: spacing.xs }}>
              <VideoMessageBubble message={message} onOpenMedia={onOpenMedia} />
              {message.text ? (
                <Text selectable style={{ color: colors.text, fontFamily: 'Inter_400Regular', fontSize: messageFontSize }}>
                  {message.text}
                </Text>
              ) : null}
            </View>
          ) : isDocumentMessage ? (
            <View style={{ gap: spacing.xs }}>
              <DocumentMessageBubble message={message} />
              {message.text ? (
                <Text selectable style={{ color: colors.text, fontFamily: 'Inter_400Regular', fontSize: messageFontSize }}>
                  {message.text}
                </Text>
              ) : null}
            </View>
          ) : isImageMessage ? (
            <View style={{ gap: spacing.sm }}>
              <View style={{
                width: photoEntries.length === 1 ? 236 : 242,
                flexDirection: 'row',
                flexWrap: 'wrap',
                gap: 3,
                overflow: 'hidden',
                borderRadius: radii.md,
              }}>
                {photoEntries.slice(0, 4).map((photo, index) => {
                  const single = photoEntries.length === 1;
                  const sourceUri = photoSources[photo.id];
                  const imageHeight = photo.width > 0
                    ? Math.min(300, Math.max(130, 236 * photo.height / photo.width))
                    : 190;
                  return (
                    <Pressable
                      key={photo.id}
                      accessibilityRole="button"
                      accessibilityLabel={sourceUri
                        ? `Ouvrir la photo ${index + 1} sur ${photoEntries.length}`
                        : online ? 'Télécharger la photo' : 'Photo non téléchargée'}
                      onPress={() => {
                        if (sourceUri) onOpenMedia(message.id, photo.id);
                        else if (online) setPhotoReloadKey((value) => value + 1);
                      }}
                      style={{
                        width: single ? '100%' : '49%',
                        height: single ? imageHeight : 108,
                        alignItems: 'center',
                        justifyContent: 'center',
                        overflow: 'hidden',
                        backgroundColor: colors.raised,
                      }}
                    >
                      {sourceUri ? (
                        <Image
                          source={{ uri: sourceUri }}
                          contentFit={single ? 'contain' : 'cover'}
                          transition={180}
                          accessibilityLabel={`Photo ${index + 1} du message`}
                          style={{ width: '100%', height: '100%' }}
                        />
                      ) : photoLoading ? (
                        <ActivityIndicator color={colors.primary} />
                      ) : (
                        <View style={{ alignItems: 'center', gap: spacing.xs }}>
                          <AppIcon name="photo" size={24} color={colors.mutedText} />
                          <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                            {photoLoadFailed ? 'Réessayer' : 'Télécharger'}
                          </Text>
                          <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                            {photo.size < 1024 * 1024
                              ? `${Math.max(1, Math.round(photo.size / 1024))} Ko`
                              : `${(photo.size / (1024 * 1024)).toFixed(1)} Mo`}
                          </Text>
                        </View>
                      )}
                      {photoEntries.length > 4 && index === 3 ? (
                        <View style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: '#00000088' }}>
                          <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_600SemiBold', fontSize: 24 }}>
                            +{photoEntries.length - 4}
                          </Text>
                        </View>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
              {message.text ? (
                <Text selectable style={{ color: colors.text, fontFamily: 'Inter_400Regular', fontSize: messageFontSize }}>
                  {message.text}
                </Text>
              ) : null}
            </View>
          ) : isAudio ? (
            <View style={{ width: 254, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <Avatar
                name={mine ? 'Toi' : senderName}
                initials={initials(mine ? 'Toi' : senderName)}
                size={36}
                source={avatarUri ? { uri: avatarUri } : undefined}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={audioPlaying ? 'Mettre le vocal en pause' : 'Lire le message vocal'}
                onPress={onAudioPress}
                style={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: colors.primary }}
              >
                <Text style={{ color: colors.onPrimary, fontSize: 17 }}>{audioPlaying ? 'Ⅱ' : '▶'}</Text>
              </Pressable>
              <View style={{ flex: 1 }}>
                <View accessibilityLabel="Forme d’onde du message vocal" style={{ height: 28, flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                  {(waveform.length === 40 ? waveform : Array.from({ length: 40 }, () => 0.2)).map((height, index) => (
                    <View
                      key={index}
                      style={{
                        flex: 1,
                        minWidth: 2,
                        height: Math.max(3, Math.round(height * 24)),
                        borderRadius: radii.pill,
                        backgroundColor: index / 40 <= audioProgress ? colors.primary : colors.mutedText,
                        opacity: index / 40 <= audioProgress ? 1 : 0.55,
                      }}
                    />
                  ))}
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    {audioPlaying ? formatAudioTime(audioPosition) : formatAudioTime(audioDuration)}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Vitesse de lecture ${playbackRate} fois`}
                    onPress={onPlaybackRatePress}
                    style={{ paddingHorizontal: spacing.xs, paddingVertical: 2, borderRadius: radii.sm, backgroundColor: colors.raised }}
                  >
                    <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>{playbackRate}×</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : (
            <Text selectable style={{ color: colors.text, fontFamily: 'Inter_400Regular', fontSize: messageContentFontSize, lineHeight: Math.round(messageContentFontSize * 1.25) }}>
              {parts.map((part, index) =>
                /^https?:\/\//.test(part) ? (
                  <Text
                    key={`${index}-${part}`}
                    accessibilityRole="link"
                    onPress={() => openLink(part)}
                    style={{ color: colors.primary, textDecorationLine: 'underline' }}
                  >
                    {part}
                  </Text>
                ) : <Text key={`${index}-${part}`}>{part}</Text>,
              )}
            </Text>
          )}
            </>
          )}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 5, marginTop: 3 }}>
            {message.status === 'failed' ? (
              <>
                <Pressable accessibilityRole="button" accessibilityLabel="Réessayer l’envoi" onPress={onRetry}>
                  <Text style={{ color: colors.danger, fontSize: typography.caption, fontFamily: 'Inter_600SemiBold' }}>
                    Réessayer
                  </Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel="Supprimer le message en échec" onPress={onDelete}>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    Supprimer
                  </Text>
                </Pressable>
              </>
            ) : null}
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
              {formatMessageTime(message.createdAt)}
            </Text>
            {mine && !message.deletedForAll ? <Receipt status={message.status} sent /> : null}
            {mine && message.listened ? (
              <Text accessibilityLabel="Vocal écouté" style={{ color: '#2587D8', fontSize: 13 }}>🎙</Text>
            ) : null}
            {mine && uploadProgress !== null ? (
              <>
                <Text accessibilityLabel={`Envoi à ${uploadProgress} pour cent`} style={{ color: colors.primary, fontSize: typography.caption }}>
                  {uploadProgress}%
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Annuler l’envoi du média" onPress={onCancelUpload}>
                  <Text style={{ color: colors.danger, fontSize: typography.caption }}>Annuler</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </Pressable>
      </ReanimatedSwipeable>
    </Animated.View>
  );
}

function TypingIndicator({ name }: { name: string }) {
  const { colors } = useTheme();
  const dots = useRef([new RNAnimated.Value(0.35), new RNAnimated.Value(0.35), new RNAnimated.Value(0.35)]).current;
  useEffect(() => {
    const animations = dots.map((dot, index) =>
      RNAnimated.loop(RNAnimated.sequence([
        RNAnimated.delay(index * 150),
        RNAnimated.timing(dot, { toValue: 1, duration: 260, useNativeDriver: true }),
        RNAnimated.timing(dot, { toValue: 0.35, duration: 300, useNativeDriver: true }),
        RNAnimated.delay((2 - index) * 150),
      ])),
    );
    animations.forEach((animation) => animation.start());
    return () => animations.forEach((animation) => animation.stop());
  }, [dots]);
  return (
    <Animated.View
      entering={FadeIn.duration(140)}
      accessibilityLabel={`${name} est en train d’écrire`}
      style={{
        alignSelf: 'flex-start',
        minHeight: 36,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: spacing.md,
        gap: 5,
        borderRadius: radii.lg,
        backgroundColor: colors.receivedBubble,
        borderWidth: 1,
        borderColor: colors.border,
        marginLeft: spacing.lg,
        marginBottom: spacing.sm,
      }}
    >
      {dots.map((opacity, index) => (
        <RNAnimated.View
          key={index}
          style={{
            width: 6,
            height: 6,
            borderRadius: radii.pill,
            backgroundColor: colors.mutedText,
            opacity,
          }}
        />
      ))}
    </Animated.View>
  );
}

export function ConversationPanel({ conversationId, split = false, focusComposer = false }: ConversationPanelProps) {
  useDateTimeRefresh();
  const { t } = useTranslation(['groups', 'common']);
  const { colors } = useTheme();
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const isOnline = useSyncStore((state) => state.isOnline);
  const uploadingMessageId = useSyncStore((state) => state.uploadingMessageId);
  const currentUploadProgress = useSyncStore((state) => state.uploadProgress);
  const readReceiptsEnabled = useAuthStore((state) => state.readReceiptsEnabled);
  const audioRecorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    directory: 'document',
    isMeteringEnabled: true,
  });
  const recorderStatus = useAudioRecorderState(audioRecorder, 180);
  const audioPlayer = useAudioPlayer(null, { updateInterval: 160 });
  const audioPlayerStatus = useAudioPlayerStatus(audioPlayer);
  const [conversation, setConversation] = useState<Conversation>();
  const [groupParticipantNames, setGroupParticipantNames] = useState<Record<string, string>>({});
  const [groupParticipantVerified, setGroupParticipantVerified] = useState<Record<string, boolean>>({});
  const [peerBlocked, setPeerBlocked] = useState(false);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [groupSystemEvents, setGroupSystemEvents] = useState<GroupSystemEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [inputHeight, setInputHeight] = useState(44);
  const [composerAreaHeight, setComposerAreaHeight] = useState(68);
  const [emojiSearchFocused, setEmojiSearchFocused] = useState(false);
  const [inputSelection, setInputSelection] = useState({ start: 0, end: 0 });
  const [replyingTo, setReplyingTo] = useState<ConversationMessage>();
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [gallerySaveState, setGallerySaveState] = useState<GallerySaveState>();
  const [isTyping, setIsTyping] = useState(false);
  const [isPeerOnline, setIsPeerOnline] = useState(false);
  const [peerLastSeenAt, setPeerLastSeenAt] = useState<string | null>(null);
  const [manageGroupVisible, setManageGroupVisible] = useState(false);
  const [contactVisible, setContactVisible] = useState(false);
  const [reportVisible, setReportVisible] = useState(false);
  const [reportBlockAfter, setReportBlockAfter] = useState(false);
  const [reportReason, setReportReason] = useState<ReportSubmission['reason'] | ''>('');
  const [reportComment, setReportComment] = useState('');
  const [reportAttachMessages, setReportAttachMessages] = useState(false);
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportSuccess, setReportSuccess] = useState<'sent' | 'queued' | 'block_error' | null>(null);
  const [reportError, setReportError] = useState('');
  const [reportPendingSubmission, setReportPendingSubmission] = useState<ReportSubmission | null>(null);
  const [conversationOptionsStep, setConversationOptionsStep] = useState<ConversationOptionsStep>('closed');
  const conversationOptionsStepRef = useRef<ConversationOptionsStep>('closed');
  const resolvingPendingConversation = useRef(false);
  const [optionsBlockTarget, setOptionsBlockTarget] = useState(false);
  const clearConfirmationMessages = useRef<ConversationMessage[]>([]);
  const [mediaInfoVisible, setMediaInfoVisible] = useState(false);
  const [mediaInfoTab, setMediaInfoTab] = useState<'media' | 'documents' | 'links'>('media');
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [inputMode, setInputMode] = useState<InputMode>('none');
  const emojiVisible = inputMode === 'emojis';
  const attachmentMenuVisible = inputMode === 'attachments';
  const [newMessages, setNewMessages] = useState(0);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [messageMenu, setMessageMenu] = useState<ConversationMessage>();
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(() => new Set());
  const [deleteConfirmation, setDeleteConfirmation] = useState<{
    messages: ConversationMessage[];
    allowDeleteAll: boolean;
  }>();
  const [deletionUndoId, setDeletionUndoId] = useState<string>();
  const [toastMessage, setToastMessage] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [recordingLocked, setRecordingLocked] = useState(false);
  const [recordingPaused, setRecordingPaused] = useState(false);
  const [microphoneHelpVisible, setMicrophoneHelpVisible] = useState(false);
  const [activeAudioId, setActiveAudioId] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const [recordingSamples, setRecordingSamples] = useState<number[]>([]);
  const [selectedPhotos, setSelectedPhotos] = useState<ImagePickerAsset[]>([]);
  const [photoCaption, setPhotoCaption] = useState('');
  const [photoQualityHD, setPhotoQualityHD] = useState(false);
  const [photoTransforms, setPhotoTransforms] = useState<Record<string, PhotoTransform>>({});
  const [photoPreviewVisible, setPhotoPreviewVisible] = useState(false);
  const [sendingPhotos, setSendingPhotos] = useState(false);
  const [videoDraft, setVideoDraft] = useState<VideoDraft>();
  const [videoPreviewVisible, setVideoPreviewVisible] = useState(false);
  const [videoCaption, setVideoCaption] = useState('');
  const [sendingVideo, setSendingVideo] = useState(false);
  const [documentDraft, setDocumentDraft] = useState<DocumentDraft>();
  const [documentPreviewVisible, setDocumentPreviewVisible] = useState(false);
  const [documentCaption, setDocumentCaption] = useState('');
  const [sendingDocument, setSendingDocument] = useState(false);
  const webPhotoObjectUrls = useRef(new Set<string>());
  const outgoingMessageStartedAt = useRef(new Map<string, number>());
  const listRef = useRef<FlatList<TimelineRow> | null>(null);
  const listTouchStart = useRef<{ x: number; y: number } | null>(null);
  const chatListContentPadding = useSharedValue(0);
  const inputRef = useRef<TextInput>(null);
  useEffect(() => {
    setIsPeerOnline(false);
    setPeerLastSeenAt(null);
  }, [conversationId]);
  useEffect(() => {
    if (!focusComposer || !conversationId) return;
    setInputMode('keyboard');
    const timer = setTimeout(() => inputRef.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [conversationId, focusComposer]);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wasAtBottom = useRef(true);
  const messagesRef = useRef(messages);
  const readReceiptsEnabledRef = useRef(readReceiptsEnabled);
  const recordingVoiceRef = useRef(false);
  const recordingLockedRef = useRef(false);
  const recordingCancelledRef = useRef(false);
  const longPressTriggeredRef = useRef(false);
  const gestureHeldRef = useRef(false);
  const gestureStartRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const recordingSamplesRef = useRef<number[]>([]);
  const finishedVoiceIdRef = useRef<string | null>(null);
  const playbackStartedIdRef = useRef<string | null>(null);
  const listenedSyncRef = useRef(new Set<string>());
  const readReceiptInFlightRef = useRef(new Set<string>());
  const missingReadCursorRef = useRef(new Set<string>());
  const lastConfirmedReadCursorRef = useRef<string | null>(null);
  const recordingPulse = useRef(new RNAnimated.Value(1)).current;
  const selectedMessages = useMemo(
    () => messages.filter((message) => selectedMessageIds.has(message.id) && !message.deletedForAll),
    [messages, selectedMessageIds],
  );

  useEffect(() => {
    if (!selectedMessages.length) return;
    setInputMode('none');
    NativeKeyboard.dismiss();
  }, [selectedMessages.length]);

  const releasePhotoPreviewUri = useCallback((uri: string) => {
    if (Platform.OS === 'web' && webPhotoObjectUrls.current.delete(uri)) URL.revokeObjectURL(uri);
  }, []);

  const clearPhotoSelection = useCallback(() => {
    for (const photo of selectedPhotos) releasePhotoPreviewUri(photo.uri);
    setSelectedPhotos([]);
    setPhotoCaption('');
    setPhotoTransforms({});
    setPhotoPreviewVisible(false);
  }, [releasePhotoPreviewUri, selectedPhotos]);

  useLayoutEffect(() => {
    for (const [clientMessageId, startedAt] of outgoingMessageStartedAt.current) {
      const message = messages.find((candidate) =>
        candidate.id === clientMessageId || candidate.clientMessageId === clientMessageId,
      );
      if (!message) {
        outgoingMessageStartedAt.current.delete(clientMessageId);
        continue;
      }
      if (message.status === 'failed') {
        outgoingMessageStartedAt.current.delete(clientMessageId);
        continue;
      }
      if (message.status === 'sending') continue;
      const displayedAt = performance.now();
      console.info('message_send_client_timing', {
        clientMessageId,
        t0: startedAt,
        t5: displayedAt,
        appToBubbleMs: displayedAt - startedAt,
      });
      outgoingMessageStartedAt.current.delete(clientMessageId);
    }
  }, [messages]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => {
    setSelectedMessageIds((current) => {
      const visibleIds = new Set(messages
        .filter((message) => !message.deletedForAll)
        .map((message) => message.id));
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [messages]);
  useEffect(() => { readReceiptsEnabledRef.current = readReceiptsEnabled; }, [readReceiptsEnabled]);
  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  useEffect(() => subscribeMessageDeletionFailures((failedConversationId, message) => {
    if (failedConversationId !== conversationId) return;
    setErrorMessage(message);
    void getLocalMessages(failedConversationId).then(setMessages).catch((error: unknown) => {
      console.error('Impossible de restaurer les messages après le refus de suppression.', error);
    });
  }), [conversationId]);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let active = true;
    const addFiles = async (files: File[]) => {
      const imageFiles = files.filter((file) => file.type.startsWith('image/')).slice(0, 10);
      if (!imageFiles.length) return;
      const assets = await Promise.all(imageFiles.map(async (file) => {
        const uri = URL.createObjectURL(file);
        webPhotoObjectUrls.current.add(uri);
        let width = 0;
        let height = 0;
        try {
          const bitmap = await createImageBitmap(file);
          width = bitmap.width;
          height = bitmap.height;
          bitmap.close();
        } catch (error) {
          console.warn('Impossible de lire les dimensions de la photo collée.', error);
        }
        return {
          uri,
          width,
          height,
          type: 'image' as const,
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type,
          file,
        } satisfies ImagePickerAsset;
      }));
      if (!active) {
        for (const asset of assets) releasePhotoPreviewUri(asset.uri);
        return;
      }
      setSelectedPhotos(assets);
      setPhotoCaption('');
      setPhotoTransforms({});
      setPhotoPreviewVisible(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (Array.from(event.dataTransfer?.items ?? []).some((item) => item.kind === 'file' && item.type.startsWith('image/'))) {
        event.preventDefault();
      }
    };
    const onDrop = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.some((file) => file.type.startsWith('image/'))) return;
      event.preventDefault();
      void addFiles(files).catch((error: unknown) => {
        console.error('Impossible d’ajouter les photos déposées.', error);
        setErrorMessage('Impossible de lire les photos déposées.');
      });
    };
    const onPaste = (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.items ?? [])
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => Boolean(file));
      if (!files.length) return;
      event.preventDefault();
      void addFiles(files).catch((error: unknown) => {
        console.error('Impossible d’ajouter la photo du presse-papiers.', error);
        setErrorMessage('Impossible de lire la photo copiée.');
      });
    };
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('drop', onDrop);
    document.addEventListener('paste', onPaste);
    return () => {
      active = false;
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
      document.removeEventListener('paste', onPaste);
      for (const uri of webPhotoObjectUrls.current) URL.revokeObjectURL(uri);
      webPhotoObjectUrls.current.clear();
    };
  }, [releasePhotoPreviewUri]);

  useEffect(() => {
    if (!recordingVoice) {
      recordingPulse.setValue(1);
      return;
    }
    const pulse = RNAnimated.loop(RNAnimated.sequence([
      RNAnimated.timing(recordingPulse, { toValue: 0.25, duration: 450, useNativeDriver: true }),
      RNAnimated.timing(recordingPulse, { toValue: 1, duration: 450, useNativeDriver: true }),
    ]));
    pulse.start();
    return () => pulse.stop();
  }, [recordingPulse, recordingVoice]);

  useEffect(() => {
    if (!conversationId) return;
    let active = true;
    const hydrate = () => {
      void Promise.all([
        getLocalConversation(conversationId),
        getLocalMessages(conversationId),
      ]).then(([localConversation, localMessages]) => {
        if (!active) return;
        if (localConversation) setConversation(localConversation);
        setMessages(localMessages);
      }).catch((error: unknown) => {
        console.error('Impossible d’actualiser le chat depuis la base locale.', error);
      });
    };
    hydrate();
    const unsubscribe = subscribeLocalChanges(hydrate);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [conversationId]);

  useEffect(() => {
    setGroupParticipantNames({});
    setGroupParticipantVerified({});
    if (
      !conversationId ||
      conversation?.id !== conversationId ||
      conversation.type !== 'group'
    ) return;

    let active = true;
    const cacheKey = `group-participant-names:${conversationId}`;
    void (async () => {
      try {
        const cachedNames = await getLocalPreference(cacheKey);
        if (active) setGroupParticipantNames(parseCachedGroupParticipantNames(cachedNames));
      } catch (error) {
        console.error('Impossible de lire les noms des membres du groupe en cache.', error);
      }

      if (!active || !isOnline || !accessToken) return;
      try {
        const { participants } = await conversationApi.getParticipants(conversationId, accessToken);
        if (!active) return;
        const names = Object.fromEntries(participants.map((participant) => [participant.id, participant.displayName]));
        setGroupParticipantNames(names);
        setGroupParticipantVerified(Object.fromEntries(participants.map((participant) => [participant.id, participant.isVerified])));
        void setLocalPreference(cacheKey, names).catch((error: unknown) => {
          console.error('Impossible d’enregistrer les noms des membres du groupe en cache.', error);
        });
      } catch (error) {
        if (!active) return;
        console.error('Impossible de charger les noms des membres du groupe.', error);
        setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les noms des membres du groupe.'));
      }
    })();

    return () => {
      active = false;
    };
  }, [accessToken, conversation?.id, conversation?.type, conversationId, isOnline]);

  const scrollToLatest = useCallback((animated = true) => {
    listRef.current?.scrollToOffset({ offset: 0, animated });
    wasAtBottom.current = true;
    setShowScrollButton(false);
    setNewMessages(0);
  }, []);

  const inputLineHeight = Math.ceil(typography.body * 1.35 * PixelRatio.getFontScale());
  const minInputHeight = Math.max(44, inputLineHeight + spacing.xs * 2);
  const maxInputHeight = Math.max(
    minInputHeight,
    inputLineHeight * 5 + spacing.xs * 2,
  );
  const emojiPanelHeight = Math.max(220, Math.min(330, windowHeight * 0.43));
  const emojiPanelVisible = emojiVisible;
  const emojiBottomAreaHeight = messageMenu || emojiSearchFocused ? 60 : emojiPanelHeight;

  useEffect(() => {
    chatListContentPadding.value =
      composerAreaHeight +
      (Platform.OS === 'web' ? 0 : insets.bottom) +
      spacing.md +
      (emojiPanelVisible ? emojiBottomAreaHeight : 0);
  }, [
    chatListContentPadding,
    composerAreaHeight,
    emojiBottomAreaHeight,
    emojiPanelVisible,
    insets.bottom,
  ]);

  useEffect(() => {
    if (!emojiPanelVisible) return;
    if (Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setInputMode('none');
      return true;
    });
    return () => subscription.remove();
  }, [emojiPanelVisible]);

  useEffect(() => {
    if (Platform.OS !== 'web' || !emojiVisible) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setInputMode('none');
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [emojiVisible]);

  const applyReadReceipt = useCallback((throughMessageId: string, status: 'delivered' | 'read') => {
    setMessages((current) => {
      const target = current.findIndex((message) => message.id === throughMessageId);
      if (target < 0) return current;
      const updatedMessages = current.map((message, index) => {
        if (message.senderId !== user?.id || index > target) return message;
        const rank = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
        return rank[message.status] >= rank[status] ? message : { ...message, status };
      });
      if (updatedMessages.some((message, index) => message !== current[index])) {
        void saveMessages(updatedMessages).catch((error: unknown) => {
          console.error('Impossible d’enregistrer le statut du reçu localement.', error);
        });
      }
      return updatedMessages;
    });
  }, [user?.id]);

  const confirmMessagesRead = useCallback(async (message: ConversationMessage) => {
    if (
      !conversationId ||
      !accessToken ||
      AppState.currentState !== 'active' ||
      !readReceiptsEnabledRef.current ||
      !message.id ||
      message.id === lastConfirmedReadCursorRef.current ||
      missingReadCursorRef.current.has(message.id) ||
      readReceiptInFlightRef.current.has(message.id)
    ) return;

    readReceiptInFlightRef.current.add(message.id);
    try {
      if (user?.id && realtimeSocketManager.sendReceipt(
        user.id,
        conversationId,
        message.id,
        message.seq,
        'read',
      )) {
        lastConfirmedReadCursorRef.current = message.id;
        return;
      }
      await conversationApi.markMessagesRead(conversationId, message.id, accessToken);
      lastConfirmedReadCursorRef.current = message.id;
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'INVALID_CURSOR') {
        missingReadCursorRef.current.add(message.id);
        return;
      }
      console.warn('Impossible de confirmer la lecture.', error);
    } finally {
      readReceiptInFlightRef.current.delete(message.id);
    }
  }, [accessToken, conversationId, user?.id]);

  const markVisibleRead = useRef<(message: ConversationMessage) => void>(() => {});
  markVisibleRead.current = (message) => {
    if (message.senderId === user?.id || !readReceiptsEnabledRef.current) return;
    void confirmMessagesRead(message);
  };
  const viewabilityConfig = useRef({
    itemVisiblePercentThreshold: 50,
    minimumViewTime: 450,
  }).current;
  const onViewableItemsChanged = useRef(({
    viewableItems,
  }: { viewableItems: Array<ViewToken<TimelineRow>> }) => {
    const visibleIncoming = viewableItems
      .map(({ item }) => item)
      .filter((row): row is Extract<TimelineRow, { kind: 'message' }> =>
        row.kind === 'message' &&
        row.message.senderId !== user?.id &&
        typeof row.message.seq === 'number')
      .sort((left, right) => left.message.seq! - right.message.seq!);
    const latestVisible = visibleIncoming[visibleIncoming.length - 1];
    if (latestVisible) markVisibleRead.current(latestVisible.message);
  }).current;

  const loadOlder = useCallback(async () => {
    if (!conversationId || !accessToken || !nextBefore || isLoadingOlder) return;
    setIsLoadingOlder(true);
    try {
      const page = await conversationApi.getMessagePage(conversationId, accessToken, nextBefore);
      const visibleMessages = await filterLocallyDeletedMessages(page.messages);
      await saveMessages(visibleMessages);
      setMessages((current) => mergeMessages(current, visibleMessages));
      setNextBefore(page.nextBefore);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de charger les anciens messages.'));
    } finally {
      setIsLoadingOlder(false);
    }
  }, [accessToken, conversationId, isLoadingOlder, nextBefore]);

  const sendMessage = useCallback(async (retryMessage?: ConversationMessage) => {
    const sendPressedAt = performance.now();
    if (!conversationId || !accessToken || (conversation?.type === 'direct' && peerBlocked)) return;
    const text = retryMessage?.text ?? draft.trim();
    if (!text) return;
    if (text.length > 4000) {
      setErrorMessage('Un message ne peut pas dépasser 4 000 caractères.');
      return;
    }
    if (conversation?.id.startsWith('client:') && resolvingPendingConversation.current) return;
    const clientMessageId = retryMessage?.id ?? Crypto.randomUUID();
    const realtimeEligible = !retryMessage && !replyingTo?.id && Boolean(user?.id);
    if (realtimeEligible) outgoingMessageStartedAt.current.set(clientMessageId, sendPressedAt);
    let activeConversationId = conversationId;
    const initialStatus = getInitialOutgoingStatus(realtimeEligible, Boolean(retryMessage));
    let optimistic: ConversationMessage = retryMessage
      ? { ...retryMessage, status: initialStatus }
      : {
          id: clientMessageId,
          conversationId: activeConversationId,
          senderId: user?.id ?? '',
          text,
          createdAt: new Date().toISOString(),
          status: initialStatus,
          reactions: [],
          replyTo: replyingTo
            ? { id: replyingTo.id, text: replyingTo.text, senderId: replyingTo.senderId }
            : null,
          storyPreview: null,
        };
    setErrorMessage('');
    if (!retryMessage) {
      setMessages((current) => mergeMessages(current, [optimistic]));
      setDraft('');
      setReplyingTo(undefined);
      setInputMode('none');
    } else {
      setMessages((current) => current.map((message) =>
        message.id === retryMessage.id ? { ...message, status: initialStatus } : message,
      ));
    }
    scrollToLatest();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
      console.warn('Retour haptique indisponible.', error);
    });
    if (conversation?.id.startsWith('client:') && conversation.peerUserId) {
      if (isOnline === false) {
        if (!retryMessage) {
          outgoingMessageStartedAt.current.delete(clientMessageId);
          setMessages((current) => current.filter((message) => message.id !== clientMessageId));
          setDraft(text);
          setReplyingTo(replyingTo);
        }
        return;
      }
      resolvingPendingConversation.current = true;
      setErrorMessage('');
      try {
        const created = await conversationApi.createFromUser(
          { userId: conversation.peerUserId },
          accessToken,
        );
        activeConversationId = created.id;
        await replaceLocalConversation(conversationId, created);
        setConversation(created);
        optimistic = { ...optimistic, conversationId: activeConversationId };
        setMessages((current) => current.map((message) =>
          message.id === clientMessageId ? optimistic : message,
        ));
      } catch (error) {
        if (!retryMessage) {
          outgoingMessageStartedAt.current.delete(clientMessageId);
          setMessages((current) => current.filter((message) => message.id !== clientMessageId));
          setDraft(text);
          setReplyingTo(replyingTo);
        }
        setErrorMessage(error instanceof ApiClientError && error.code === 'USER_NOT_FOUND'
          ? i18n.t('profile:share.unavailable')
          : getApiErrorMessage(error, i18n.t('profile:share.createFailed')));
        resolvingPendingConversation.current = false;
        return;
      }
      resolvingPendingConversation.current = false;
    }
    const immediateSend = realtimeEligible && user?.id
      ? realtimeSocketManager.sendMessage(
          user.id,
          activeConversationId,
          clientMessageId,
          text,
          sendPressedAt,
        )
      : Promise.resolve(null);
    let queuedLocally = true;
    try {
      await enqueueMessage(optimistic);
    } catch (error) {
      queuedLocally = false;
      console.error('Impossible d’enregistrer le message dans la file locale.', error);
      setErrorMessage('Impossible d’enregistrer ce message sur cet appareil.');
    }
    try {
      const serverMessage = await immediateSend;
      if (serverMessage && queuedLocally) {
        await acknowledgeQueuedMessage(clientMessageId, serverMessage, [], false);
      }
      if (!serverMessage && queuedLocally) wakeSync();
    } catch (error) {
      console.warn('L’envoi WebSocket direct a échoué ; la file locale sera synchronisée.', error);
      if (queuedLocally) wakeSync();
    }
    if (activeConversationId !== conversationId) {
      router.replace({
        pathname: '/(app)/conversation/[id]',
        params: { id: activeConversationId, focus: '1' },
      });
    }
  }, [accessToken, conversation, conversationId, draft, isOnline, peerBlocked, replyingTo, router, scrollToLatest, user?.id]);

  useEffect(() => {
    const peerUserId = conversation?.type === 'direct' ? conversation.peerUserId : null;
    if (!peerUserId || !accessToken || !user?.id) {
      setPeerBlocked(false);
      return;
    }
    let active = true;
    const cacheKey = `blocked-user-ids:${user.id}`;
    void (async () => {
      if (isOnline === false) {
        const cached = await getLocalPreference(cacheKey);
        if (active && Array.isArray(cached)) {
          setPeerBlocked(cached.includes(peerUserId));
        }
        return;
      }
      const contacts = await blocksApi.listAll(accessToken);
      if (!active) return;
      const ids = contacts.map((contact) => contact.userId);
      setPeerBlocked(ids.includes(peerUserId));
      await replaceBlockedContactsCache(user.id, contacts);
    })().catch((error: unknown) => {
      if (active) setErrorMessage(getApiErrorMessage(error, 'Impossible de vérifier la liste des contacts bloqués.'));
    });
    return () => { active = false; };
  }, [accessToken, conversation?.peerUserId, conversation?.type, isOnline, user?.id]);

  useEffect(() => {
    if (!recordingVoice || recordingPaused || recorderStatus.metering == null) return;
    const level = Math.max(0, Math.min(1, (recorderStatus.metering + 60) / 60));
    const next = [...recordingSamplesRef.current, level].slice(-1800);
    recordingSamplesRef.current = next;
    setRecordingSamples(next);
  }, [recorderStatus.metering, recordingPaused, recordingVoice]);

  const resetRecordingState = useCallback(() => {
    recordingVoiceRef.current = false;
    recordingLockedRef.current = false;
    setRecordingVoice(false);
    setRecordingLocked(false);
    setRecordingPaused(false);
    setRecordingSamples([]);
    recordingSamplesRef.current = [];
  }, []);

  const cancelVoiceRecording = useCallback(async () => {
    if (!recordingVoiceRef.current || recordingCancelledRef.current) return;
    recordingCancelledRef.current = true;
    try {
      await audioRecorder.stop();
      const uri = audioRecorder.uri;
      if (uri && Platform.OS === 'web') URL.revokeObjectURL(uri);
    } catch (error) {
      console.warn('Impossible d’arrêter proprement l’enregistrement vocal.', error);
    } finally {
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch((error: unknown) => {
        console.warn('Impossible de rétablir le mode audio.', error);
      });
      resetRecordingState();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    }
  }, [audioRecorder, resetRecordingState]);

  const finishVoiceRecording = useCallback(async () => {
    if (!recordingVoiceRef.current || recordingCancelledRef.current) return;
    recordingVoiceRef.current = false;
    let pendingAudioUri: string | undefined;
    try {
      await audioRecorder.stop();
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
      if (recordingCancelledRef.current) return;
      const uri = audioRecorder.uri;
      if (!uri || !conversationId || !user?.id) {
        throw new Error('L’enregistrement vocal n’est pas disponible.');
      }
      const durationSeconds = Math.min(300, Math.max(1, Math.ceil(recorderStatus.durationMillis / 1000)));
      const messageId = Crypto.randomUUID();
      const pendingAudio = {
        uri: await persistPendingAudio(messageId, uri),
        durationSeconds,
        waveform: makeWaveform(recordingSamplesRef.current),
      };
      pendingAudioUri = pendingAudio.uri;
      if (Platform.OS === 'web') URL.revokeObjectURL(uri);
      const source = await getPendingAudioSource(pendingAudio.uri);
      if (source.size > 10 * 1024 * 1024) {
        await removePendingAudio(pendingAudio.uri);
        throw new Error('Le vocal dépasse la limite de 10 Mo.');
      }
      const optimistic: ConversationMessage = {
        id: messageId,
        conversationId,
        senderId: user.id,
        text: '',
        type: 'audio',
        media: [],
        pendingAudio,
        listened: false,
        createdAt: new Date().toISOString(),
        status: 'sending',
        reactions: [],
        replyTo: replyingTo
          ? { id: replyingTo.id, text: replyingTo.text, senderId: replyingTo.senderId }
          : null,
        storyPreview: null,
      };
      await enqueueMessage(optimistic);
      setMessages((current) => mergeMessages(current, [optimistic]));
      setReplyingTo(undefined);
      scrollToLatest();
      wakeSync();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      console.error('Impossible de préparer le message vocal.', error);
      if (pendingAudioUri) {
        await removePendingAudio(pendingAudioUri).catch((cleanupError: unknown) => {
          console.error('Impossible de supprimer un vocal local non mis en file.', cleanupError);
        });
      }
      setErrorMessage(error instanceof Error ? error.message : 'Impossible de préparer le message vocal.');
    } finally {
      if (audioRecorder.uri && Platform.OS === 'web') URL.revokeObjectURL(audioRecorder.uri);
      recordingCancelledRef.current = false;
      resetRecordingState();
    }
  }, [audioRecorder, conversationId, recorderStatus.durationMillis, replyingTo, resetRecordingState, scrollToLatest, user?.id]);

  const startVoiceRecording = useCallback(async (locked: boolean) => {
    if (peerBlocked && conversation?.type === 'direct') return;
    if (recordingVoiceRef.current) return;
    recordingCancelledRef.current = false;
    try {
      const permission = await requestRecordingPermissionsAsync();
      if (!permission.granted) {
        setMicrophoneHelpVisible(true);
        return;
      }
      if (!locked && !gestureHeldRef.current) {
        setErrorMessage('Micro autorisé. Maintiens le bouton pour enregistrer un vocal.');
        return;
      }
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        interruptionMode: 'doNotMix',
      });
      await audioRecorder.prepareToRecordAsync();
      audioRecorder.record();
      recordingVoiceRef.current = true;
      recordingLockedRef.current = locked;
      setRecordingVoice(true);
      setRecordingLocked(locked);
      setRecordingPaused(false);
      recordingSamplesRef.current = [];
      setRecordingSamples([]);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      console.error('Impossible de démarrer l’enregistrement vocal.', error);
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch((modeError: unknown) => {
        console.warn('Impossible de rétablir le mode audio.', modeError);
      });
      setMicrophoneHelpVisible(true);
    }
  }, [audioRecorder, conversation?.type, peerBlocked]);

  useEffect(() => {
    if (!peerBlocked || conversation?.type !== 'direct') return;
    setInputMode('none');
    setPhotoPreviewVisible(false);
    setVideoPreviewVisible(false);
    setDocumentPreviewVisible(false);
    setReplyingTo(undefined);
    setMessageMenu(undefined);
    if (recordingVoiceRef.current) void cancelVoiceRecording();
  }, [cancelVoiceRecording, conversation?.type, peerBlocked]);

  const playAudioMessage = useCallback(async (message: ConversationMessage) => {
    if (activeAudioId === message.id) {
      if (audioPlayerStatus.playing) audioPlayer.pause();
      else {
        playbackStartedIdRef.current = null;
        finishedVoiceIdRef.current = null;
        audioPlayer.play();
      }
      return;
    }
    try {
      let sourceUri: string;
      if (message.pendingAudio) {
        sourceUri = await getPendingAudioPlaybackUri(message.pendingAudio.uri);
      } else {
        const audioMedia = message.media?.find((media) => media.type === 'audio');
        if (!audioMedia || !accessToken) throw new Error('Le fichier vocal est indisponible.');
        sourceUri = (await conversationApi.getMediaUrl(audioMedia.id, accessToken)).mediaUrl;
      }
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true, interruptionMode: 'doNotMix' });
      audioPlayer.replace({ uri: sourceUri });
      audioPlayer.setPlaybackRate(playbackRate, 'medium');
      setActiveAudioId(message.id);
      playbackStartedIdRef.current = null;
      finishedVoiceIdRef.current = null;
      audioPlayer.play();
      if (message.senderId !== user?.id && !message.listened) {
        const listenedMessage = { ...message, listened: true };
        setMessages((current) => current.map((item) => item.id === message.id ? listenedMessage : item));
        void saveMessages([listenedMessage]).catch((error: unknown) => {
          console.error('Impossible de sauvegarder le statut d’écoute local.', error);
        });
        if (accessToken) {
          void conversationApi.markAudioListened(message.conversationId, message.id, accessToken).catch((error: unknown) => {
            console.warn('Le statut d’écoute sera actualisé lors de la prochaine synchronisation.', error);
          });
        }
      }
    } catch (error) {
      console.error('Impossible de lire le message vocal.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible de lire ce message vocal.'));
    }
  }, [accessToken, activeAudioId, audioPlayer, audioPlayerStatus.playing, playbackRate, user?.id]);

  useEffect(() => {
    if (!isOnline || !accessToken || !conversationId) return;
    for (const message of messages) {
      if (
        !message.listened ||
        message.senderId === user?.id ||
        (message.type !== 'audio' && !message.pendingAudio) ||
        listenedSyncRef.current.has(message.id)
      ) continue;
      listenedSyncRef.current.add(message.id);
      void conversationApi.markAudioListened(conversationId, message.id, accessToken).catch((error: unknown) => {
        listenedSyncRef.current.delete(message.id);
        console.warn('Le statut d’écoute sera renvoyé à la prochaine connexion.', error);
      });
    }
  }, [accessToken, conversationId, isOnline, messages.length, user?.id]);

  const changePlaybackRate = useCallback(() => {
    const nextRate: 1 | 1.5 | 2 = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    setPlaybackRate(nextRate);
    audioPlayer.setPlaybackRate(nextRate, 'medium');
  }, [audioPlayer, playbackRate]);

  useEffect(() => {
    if (recordingVoice && recorderStatus.durationMillis >= 300_000) void finishVoiceRecording();
  }, [finishVoiceRecording, recorderStatus.durationMillis, recordingVoice]);

  useEffect(() => {
    if (audioPlayerStatus.playing) playbackStartedIdRef.current = activeAudioId;
    if (
      !audioPlayerStatus.didJustFinish ||
      !activeAudioId ||
      playbackStartedIdRef.current !== activeAudioId ||
      finishedVoiceIdRef.current === activeAudioId
    ) return;
    finishedVoiceIdRef.current = activeAudioId;
    const currentIndex = messagesRef.current.findIndex((message) => message.id === activeAudioId);
    const nextAudio = messagesRef.current.slice(currentIndex + 1).find((message) =>
      message.type === 'audio' || Boolean(message.pendingAudio),
    );
    if (nextAudio) void playAudioMessage(nextAudio);
    else setActiveAudioId(null);
  }, [activeAudioId, audioPlayerStatus.didJustFinish, audioPlayerStatus.playing, playAudioMessage]);

  useEffect(() => () => {
    if (recordingVoiceRef.current) {
      void audioRecorder.stop().catch((error: unknown) => {
        console.warn('Impossible d’arrêter le vocal à la fermeture de la discussion.', error);
      });
    }
  }, [audioRecorder]);

  useEffect(() => {
    if (!conversationId || !accessToken) {
      setConversation(undefined);
      setMessages([]);
      setGroupSystemEvents([]);
      setSelectedMessageIds(new Set());
      setIsLoading(false);
      return;
    }
    let active = true;
    let unsubscribeRealtime: (() => void) | undefined;
    setNextBefore(null);
    setGroupSystemEvents([]);
    setSelectedMessageIds(new Set());
    setPeerBlocked(false);
    setDeletionUndoId(undefined);
    setToastMessage('');
    setErrorMessage('');
    setManageGroupVisible(false);
    setContactVisible(false);

    let hasCachedConversation = false;
    void Promise.all([
      getLocalConversation(conversationId).catch((error: unknown) => {
        console.error('Impossible de lire la discussion locale.', error);
        return undefined;
      }),
      getLocalMessages(conversationId).catch((error: unknown) => {
        console.error('Impossible de lire les messages locaux.', error);
        return [];
      }),
      getLocalPreference(`group-avatar-events:${conversationId}`).catch((error: unknown) => {
        console.error('Impossible de lire le cache local des événements du groupe.', error);
        return undefined;
      }),
    ]).then(([cachedConversation, cachedMessages, cachedAvatarEvents]) => {
      if (!active) return;
      hasCachedConversation = Boolean(cachedConversation);
      if (cachedConversation) setConversation(cachedConversation);
      if (cachedMessages.length) setMessages(cachedMessages);
      setGroupSystemEvents(parseCachedGroupSystemEvents(cachedAvatarEvents, conversationId));
      if (cachedConversation?.id.startsWith('client:')) {
        setIsLoading(false);
        return;
      }
      if (cachedConversation || cachedMessages.length) setIsLoading(false);
      return Promise.all([
        conversationApi.getConversation(conversationId, accessToken),
        conversationApi.getMessagePage(conversationId, accessToken),
      ]).then(async ([selected, page]) => {
        if (!active) return;
        const visibleMessages = await filterLocallyDeletedMessages(page.messages);
        void saveConversation(selected);
        void saveMessages(visibleMessages);
        setConversation(selected);
        setMessages(visibleMessages);
        setNextBefore(page.nextBefore);
        if (selected.type === 'group') {
          void conversationApi.getGroupAvatarEvents(conversationId, accessToken)
            .then(({ events }) => {
              if (!active) return;
              const history = events.map((event) => ({
                id: `${conversationId}:${event.avatarVersion}`,
                label: event.systemMessage,
                action: event.action,
                actorName: event.actorName,
                createdAt: event.createdAt,
              }));
              setGroupSystemEvents((current) => {
                const merged = mergeGroupSystemEvents(current, history);
                void setLocalPreference(`group-avatar-events:${conversationId}`, merged).catch((error: unknown) => {
                  console.error('Impossible d’enregistrer le cache des événements du groupe.', error);
                });
                return merged;
              });
            })
            .catch((error: unknown) => {
              if (active) setErrorMessage(getApiErrorMessage(error, 'Impossible de charger l’historique des changements du groupe.'));
            });
        }

        const currentUserId = user?.id;
        if (!currentUserId) return;
        unsubscribeRealtime = realtimeSocketManager.subscribeInbox(
          currentUserId,
          accessToken,
          (socketEvent) => {
            if (!active) return;
            if (socketEvent.type === 'blocks_updated') {
              if (
                socketEvent.data.userId === currentUserId &&
                socketEvent.data.blockedUserId === selected.peerUserId
              ) {
                const blocked = socketEvent.data.action === 'blocked';
                setPeerBlocked(blocked);
                if (blocked) {
                  setIsPeerOnline(false);
                  setPeerLastSeenAt(null);
                }
                void updateBlockedContactCache(
                  currentUserId,
                  socketEvent.data.blockedUserId,
                  blocked,
                  blocked
                    ? {
                        userId: socketEvent.data.blockedUserId,
                        displayName: selected.title,
                        avatarUrl: selected.avatarUrl,
                      }
                    : undefined,
                ).catch((error: unknown) => {
                  console.error('Impossible d’actualiser le cache local des blocages.', error);
                });
              }
              return;
            }
            if (
              'conversationId' in socketEvent.data &&
              socketEvent.data.conversationId &&
              socketEvent.data.conversationId !== conversationId
            ) return;
            if (socketEvent.type === 'error') {
              if (socketEvent.data.code !== 'MESSAGE_NOT_SAVED') setErrorMessage(socketEvent.data.message);
              return;
            }
            if (socketEvent.type === 'presence') {
              const isCurrentPeer = socketEvent.data.conversationId
                ? socketEvent.data.conversationId === conversationId
                : selected.type === 'direct' && selected.peerUserId === socketEvent.data.userId;
              if (isCurrentPeer) {
                setIsPeerOnline(socketEvent.data.online);
                if (socketEvent.data.lastSeenAt !== undefined) {
                  setPeerLastSeenAt(socketEvent.data.lastSeenAt);
                }
              }
              return;
            }
            if (socketEvent.type === 'group_updated') {
              if (socketEvent.data.conversationId !== conversationId) return;
              setConversation((current) => {
                if (!current || current.id !== conversationId) return current;
                const updated = {
                  ...current,
                  avatarUrl: socketEvent.data.avatarUrl,
                  avatarVersion: socketEvent.data.avatarVersion,
                  lastMessage: i18n.t(
                    socketEvent.data.action === 'changed'
                      ? 'groups:system.avatarChanged'
                      : 'groups:system.avatarRemoved',
                    { actor: socketEvent.data.actorName },
                  ),
                  lastMessageAt: socketEvent.data.createdAt,
                  lastMessageSenderId: socketEvent.data.actorId,
                  updatedAt: socketEvent.data.createdAt,
                };
                void saveConversation(updated).catch((error: unknown) => {
                  console.error('Impossible d’enregistrer localement la nouvelle photo du groupe.', error);
                });
                return updated;
              });
              setGroupSystemEvents((current) => {
                const merged = mergeGroupSystemEvents(current, [{
                  id: `${socketEvent.data.conversationId}:${socketEvent.data.avatarVersion}`,
                  label: socketEvent.data.systemMessage,
                  action: socketEvent.data.action,
                  actorName: socketEvent.data.actorName,
                  createdAt: socketEvent.data.createdAt,
                }]);
                void setLocalPreference(`group-avatar-events:${conversationId}`, merged).catch((error: unknown) => {
                  console.error('Impossible d’enregistrer le cache des événements du groupe.', error);
                });
                return merged;
              });
              if (wasAtBottom.current) scrollToLatest(false);
              return;
            }
            if (socketEvent.type === 'typing') {
              if (socketEvent.data.userId === user?.id) return;
              setIsTyping(socketEvent.data.isTyping);
              if (typingTimer.current) clearTimeout(typingTimer.current);
              if (socketEvent.data.isTyping) {
                typingTimer.current = setTimeout(() => setIsTyping(false), 4000);
              }
              return;
            }
            if (socketEvent.type === 'message_ack') {
              const { message } = socketEvent.data;
              const clientMessageId = socketEvent.data.clientMessageId ?? message.clientMessageId;
              if (!clientMessageId) return;
              if (
                message.conversationId !== conversationId &&
                !messagesRef.current.some((item) => item.id === clientMessageId)
              ) return;
              setMessages((current) => mergeMessages(
                current.filter((item) => item.id !== clientMessageId),
                [{ ...message, status: 'sent' }],
              ));
              return;
            }
            if (socketEvent.type === 'message_status') {
              const failedMessage = messagesRef.current.find((message) =>
                message.id === socketEvent.data.messageId ||
                message.id === socketEvent.data.clientMessageId,
              );
              const matchesClientMessage = failedMessage?.id === socketEvent.data.clientMessageId
                || failedMessage?.clientMessageId === socketEvent.data.clientMessageId;
              if (!failedMessage || (
                socketEvent.data.conversationId !== conversationId &&
                !matchesClientMessage
              )) return;
              const updatedMessage = { ...failedMessage, status: 'failed' as const };
              setMessages((current) => current.map((message) =>
                message.id === failedMessage.id ? updatedMessage : message,
              ));
              void saveMessages([updatedMessage]).catch((error: unknown) => {
                console.error('Impossible d’enregistrer le refus différé du message.', error);
              });
              return;
            }
            if (socketEvent.type === 'receipt') {
              if (socketEvent.data.userId === user?.id) return;
              applyReadReceipt(socketEvent.data.throughMessageId, socketEvent.data.status);
              return;
            }
            if (socketEvent.type === 'message_deleted') {
              if (socketEvent.data.conversationId !== conversationId) return;
              const deletedMessageIds = socketEvent.data.messageIds ?? [socketEvent.data.messageId];
              if (socketEvent.data.scope === 'me') {
                if (socketEvent.data.targetUserId !== user?.id) return;
                const deletedIds = new Set(deletedMessageIds);
                setMessages((current) => current.filter((message) => !deletedIds.has(message.id)));
                void Promise.all(deletedMessageIds.map((id) => removeLocalMessage(id, conversationId))).catch((error: unknown) => {
                  console.error('Impossible de supprimer le message masqué de la base locale.', error);
                });
              } else {
                setSelectedMessageIds((current) => {
                  if (![...deletedMessageIds].some((id) => current.has(id))) return current;
                  const next = new Set(current);
                  deletedMessageIds.forEach((id) => next.delete(id));
                  return next;
                });
                const deletedIds = new Set(deletedMessageIds);
                setMessages((current) => current.map((message) => deletedIds.has(message.id)
                  ? presentDeletedMessage(message, socketEvent.data.userId)
                  : message.replyTo && deletedIds.has(message.replyTo.id)
                    ? { ...message, replyTo: { ...message.replyTo, text: '', deletedForAll: true } }
                    : message));
                void markMessagesDeletedForAll(
                  conversationId,
                  deletedMessageIds,
                  true,
                  [],
                  socketEvent.data.userId,
                ).catch((error: unknown) => {
                  console.error('Impossible de marquer localement le message comme supprimé pour tous.', error);
                  setErrorMessage('Le message est supprimé pour tous, mais le cache local n’a pas été actualisé.');
                });
              }
              return;
            }
            if (socketEvent.type === 'reaction') {
              setMessages((current) => current.map((message) => {
                if (message.id !== socketEvent.data.messageId) return message;
                const remaining = message.reactions.filter((reaction) => reaction.userId !== socketEvent.data.userId);
                return {
                  ...message,
                  reactions: [...remaining, { emoji: socketEvent.data.emoji, userId: socketEvent.data.userId }],
                };
              }));
              return;
            }
            if (socketEvent.type === 'listened') {
              if (socketEvent.data.userId === user?.id) return;
              const updatedMessages = messagesRef.current
                .filter((message) => message.id === socketEvent.data.messageId && message.senderId === user?.id)
                .map((message) => ({ ...message, listened: true }));
              if (updatedMessages.length) {
                setMessages((current) => current.map((message) =>
                  message.id === socketEvent.data.messageId ? { ...message, listened: true } : message,
                ));
                void saveMessages(updatedMessages).catch((error: unknown) => {
                  console.error('Impossible d’actualiser le statut d’écoute local.', error);
                });
              }
              return;
            }
            if (socketEvent.type === 'message') {
              const incoming = socketEvent.data;
              void filterLocallyDeletedMessages([incoming]).then(async ([visible]) => {
                if (!visible) return;
                const pendingOwnMessage = visible.senderId === user?.id
                  ? messagesRef.current.find((message) =>
                      message.id === visible.id ||
                      (visible.clientMessageId !== undefined && message.id === visible.clientMessageId),
                    )
                  : undefined;
                const messageForUI = {
                  ...visible,
                  ...(pendingOwnMessage?.status === 'sending' ? { status: 'sending' as const } : {}),
                  ...(incoming.clientMessageId ? { clientMessageId: incoming.clientMessageId } : {}),
                };
                await saveMessages([messageForUI]);
                setMessages((current) => mergeMessages(
                  messageForUI.clientMessageId
                    ? current.filter((message) => message.id !== messageForUI.clientMessageId)
                    : current,
                  [messageForUI],
                ));
                if (visible.senderId !== user?.id) {
                  if (wasAtBottom.current) {
                    scrollToLatest();
                  } else {
                    setNewMessages((count) => count + 1);
                    setShowScrollButton(true);
                  }
                }
              }).catch((error: unknown) => {
                console.error('Impossible d’enregistrer le nouveau message reçu.', error);
              });
            }
          },
          (status) => {
            if (!active) return;
            if (status !== 'connected') return;
            setErrorMessage('');
            const latestIncoming = [...messagesRef.current].reverse().find((message) => message.senderId !== currentUserId);
            if (latestIncoming) {
              realtimeSocketManager.sendReceipt(
                currentUserId,
                conversationId,
                latestIncoming.id,
                latestIncoming.seq,
                'delivered',
              );
            }
          },
        );
      }).catch((error: unknown) => {
        if (active && !hasCachedConversation) {
          setErrorMessage(getApiErrorMessage(error, 'Impossible de charger cette discussion.'));
        }
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    });

    return () => {
      active = false;
      unsubscribeRealtime?.();
      if (typingTimer.current) clearTimeout(typingTimer.current);
    };
  }, [accessToken, applyReadReceipt, confirmMessagesRead, conversationId, isOnline, scrollToLatest, user?.id]);

  useEffect(() => () => {
    if (typingTimer.current) clearTimeout(typingTimer.current);
  }, []);

  const timeline = useMemo(
    () => makeTimeline(messages, user?.id, groupSystemEvents),
    [groupSystemEvents, i18n.language, messages, user?.id],
  );
  const viewerMedia = useMemo<ViewerMedia[]>(() => messages.flatMap((message) => [
    ...(message.media ?? [])
      .filter((media) => media.type === 'image' || media.type === 'video')
      .map((media) => ({
        key: media.id,
        mediaId: media.id,
        messageId: message.id,
        kind: media.type === 'video' ? 'video' as const : 'image' as const,
        fileName: media.fileName,
        mimeType: media.mimeType,
        size: media.size,
        width: media.width ?? 0,
        height: media.height ?? 0,
        message,
      })),
    ...(message.pendingImages ?? []).map((image) => ({
      key: image.uri,
      pendingUri: image.uri,
      messageId: message.id,
      kind: 'image' as const,
      fileName: image.fileName,
      mimeType: image.mimeType,
      size: image.size,
      width: image.width,
      height: image.height,
      message,
    })),
    ...(message.pendingVideo ? [{
      key: message.pendingVideo.uri,
      pendingUri: message.pendingVideo.uri,
      thumbnailUri: message.pendingVideo.thumbnailUri,
      messageId: message.id,
      kind: 'video' as const,
      fileName: message.pendingVideo.fileName,
      mimeType: message.pendingVideo.mimeType,
      size: message.pendingVideo.size,
      width: message.pendingVideo.width,
      height: message.pendingVideo.height,
      message,
    }] : []),
  ]), [messages]);
  const documentEntries = useMemo(() => messages.flatMap((message) => [
    ...(message.media ?? [])
      .filter((media) => media.type === 'document')
      .map((media) => ({
        key: media.id,
        mediaId: media.id,
        fileName: media.fileName ?? 'Document',
        mimeType: media.mimeType,
        size: media.size,
      })),
    ...(message.pendingDocument ? [{
      key: message.pendingDocument.uri,
      pendingUri: message.pendingDocument.uri,
      fileName: message.pendingDocument.fileName,
      mimeType: message.pendingDocument.mimeType,
      size: message.pendingDocument.size,
    }] : []),
  ]), [messages]);
  const conversationLinks = useMemo(() => messages.flatMap((message) =>
    (message.text.match(/https?:\/\/[^\s]+/g) ?? []).map((url) => ({
      messageId: message.id,
      url: url.replace(/[),.!?;:]+$/, ''),
      message,
    })),
  ), [messages]);

  const openMediaViewer = useCallback((messageId: string, mediaKey: string) => {
    const index = viewerMedia.findIndex((item) => item.messageId === messageId && item.key === mediaKey);
    if (index >= 0) setViewerIndex(index);
  }, [viewerMedia]);

  const beginGallerySave = useCallback((item: ViewerMedia) => {
    setGallerySaveState({ item, status: 'saving', progress: null });
    const onProgress: GallerySaveProgress = (progress) => {
      setGallerySaveState((current) => current?.item.key === item.key && current.status === 'saving'
        ? { ...current, progress }
        : current);
    };
    void saveConversationMedia(item, accessToken, isOnline ?? false, onProgress)
      .then((result) => {
        setGallerySaveState((current) => current?.item.key === item.key
          ? { ...current, status: result, progress: result === 'saved' ? 1 : current.progress }
          : current);
      })
      .catch((reason: unknown) => {
        console.warn('Impossible d’enregistrer le média dans la galerie.', reason);
        setGallerySaveState((current) => current?.item.key === item.key
          ? {
              ...current,
              status: 'error',
              permissionDenied: reason instanceof GalleryPermissionError,
            }
          : current);
      });
  }, [accessToken, isOnline]);

  const closeGallerySave = () => setGallerySaveState(undefined);
  const retryGallerySave = () => {
    if (gallerySaveState) beginGallerySave(gallerySaveState.item);
  };
  const openGallerySettings = () => {
    void Linking.openSettings().catch((reason: unknown) => {
      console.warn('Impossible d’ouvrir les réglages de l’application.', reason);
    });
  };

  const onChatListEndVisible = useCallback((visible: boolean) => {
    wasAtBottom.current = visible;
  }, []);

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const atBottom = event.nativeEvent.contentOffset.y <= 80;
    wasAtBottom.current = atBottom;
    setShowScrollButton(!atBottom && messages.some((message) => message.status === 'sent' && message.senderId !== user?.id));
    if (atBottom) {
      setNewMessages(0);
    }
  };

  const setTypingStatus = (value: string) => {
    setDraft(value);
    if (!conversationId || !user?.id) return;
    realtimeSocketManager.sendTyping(user.id, conversationId, value.trim().length > 0);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    if (value.trim()) {
      typingTimer.current = setTimeout(() => {
        realtimeSocketManager.sendTyping(user.id, conversationId, false);
      }, 1800);
    }
  };

  const insertEmojiAtSelection = (emoji: string) => {
    const start = Math.min(inputSelection.start, inputSelection.end);
    const end = Math.max(inputSelection.start, inputSelection.end);
    const nextDraft = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`;
    const caret = start + emoji.length;
    if (nextDraft.length > 4000) {
      setErrorMessage('Un message ne peut pas dépasser 4 000 caractères.');
      return;
    }
    setTypingStatus(nextDraft);
    setInputSelection({ start: caret, end: caret });
  };

  const removeTextAtSelection = () => {
    const result = deleteTextAtSelection(draft, inputSelection);
    if (result.value === draft) return;
    setTypingStatus(result.value);
    setInputSelection({ start: result.caret, end: result.caret });
  };

  const toggleEmojiPicker = () => {
    if (emojiPanelVisible) {
      setInputMode('keyboard');
      inputRef.current?.focus();
      return;
    }
    openEmojiPanel();
  };

  const openEmojiPanel = () => {
    setEmojiSearchFocused(false);
    setInputMode('emojis');
    inputRef.current?.blur();
    NativeKeyboard.dismiss();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
      console.warn('Retour haptique indisponible.', error);
    });
  };

  const openAttachmentMenu = () => {
    setInputMode('attachments');
    inputRef.current?.blur();
    NativeKeyboard.dismiss();
  };

  const canDeleteForAll = (message: ConversationMessage): boolean => {
    if (message.deletedForAll || message.status === 'sending' || message.status === 'failed') return false;
    const isGroupAdmin = conversation?.type === 'group' && conversation.myRole === 'admin';
    if (message.senderId !== user?.id) return isGroupAdmin;
    const createdAt = Date.parse(message.createdAt);
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > messageDeleteWindowMs) return false;
    return true;
  };

  const presentDeleteScopeChoices = (targetMessages: ConversationMessage[]) => {
    const activeMessages = targetMessages.filter((message) => !message.deletedForAll);
    if (!activeMessages.length) return;
    const allowDeleteAll = activeMessages.every(canDeleteForAll);
    setDeleteConfirmation({ messages: activeMessages, allowDeleteAll });
  };

  const commitMessageDeletion = async (
    targetMessages: ConversationMessage[],
    scope: 'me' | 'all',
  ) => {
    if (!conversationId) return;
    const localOnly = targetMessages.filter((message) =>
      message.status === 'sending' || message.status === 'failed');
    const persisted = targetMessages.filter((message) =>
      message.status !== 'sending' && message.status !== 'failed');
    try {
      if (persisted.length) {
        if (!accessToken) throw new Error('Connecte-toi pour synchroniser la suppression.');
        const item = await enqueueMessageDeletion(
          persisted,
          scope,
          scope === 'me' ? Date.now() + 5000 : Date.now(),
        );
        setViewerIndex(null);
        const deletedIds = new Set(persisted.map((message) => message.id));
        setMessages((current) => scope === 'me'
          ? current
              .filter((message) => !deletedIds.has(message.id))
              .map((message) => message.replyTo && deletedIds.has(message.replyTo.id)
                ? { ...message, replyTo: { ...message.replyTo, text: 'Message supprimé' } }
                : message)
          : current.map((message) => deletedIds.has(message.id)
              ? presentDeletedMessage(message, user?.id)
              : message.replyTo && deletedIds.has(message.replyTo.id)
                ? { ...message, replyTo: { ...message.replyTo, text: '', deletedForAll: true } }
                : message));
        if (scope === 'me') {
          setDeletionUndoId(item.id);
          setToastMessage('Message supprimé pour toi');
          if (toastTimer.current) clearTimeout(toastTimer.current);
          toastTimer.current = setTimeout(() => {
            setDeletionUndoId(undefined);
            setToastMessage('');
          }, 5000);
        } else {
          setToastMessage('Message supprimé pour tous');
          if (toastTimer.current) clearTimeout(toastTimer.current);
          toastTimer.current = setTimeout(() => setToastMessage(''), 3000);
        }
        wakeSync();
      }
      for (const message of localOnly) {
        cancelQueuedUpload(message.id);
        await removeLocalMessage(message.id, conversationId, false);
      }
      if (localOnly.length) {
        const localIds = new Set(localOnly.map((message) => message.id));
        setMessages((current) => current.filter((message) => !localIds.has(message.id)));
      }
      setSelectedMessageIds(new Set());
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible de supprimer ce message.'));
    }
  };

  const undoDeletion = async () => {
    if (!deletionUndoId) return;
    try {
      const item = await undoMessageDeletion(deletionUndoId);
      if (item) setMessages((current) => mergeMessages(current, item.messages));
      setDeletionUndoId(undefined);
      setToastMessage('');
      if (toastTimer.current) clearTimeout(toastTimer.current);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’annuler la suppression.'));
    }
  };

  const commitClearConversation = (currentMessages: ConversationMessage[]) => {
    if (!conversation || !accessToken) return;
    setMessages([]);
    let serverCleared = false;
    void (async () => {
      try {
        await conversationApi.clearConversation(conversation.id, accessToken);
        serverCleared = true;
        wakeSync();
        const queued = (await getOutbox()).filter((item) => item.conversationId === conversation.id);
        for (const messageId of new Set([
          ...currentMessages.map((message) => message.id),
          ...queued.map((item) => item.id),
        ])) cancelQueuedUpload(messageId);
        await clearLocalConversationMessages(conversation.id);
        const updated = await conversationApi.getConversation(conversation.id, accessToken);
        setConversation(updated);
        setToastMessage('Discussion vidée.');
      } catch (error) {
        if (!serverCleared) setMessages(currentMessages);
        setErrorMessage(serverCleared
          ? 'La discussion est vidée sur le serveur, mais le cache local doit être actualisé.'
          : getApiErrorMessage(error, 'Impossible de vider cette discussion.'));
        if (serverCleared) wakeSync();
      }
    })();
  };

  const clearConversation = () => {
    if (!conversation || !accessToken) return;
    const currentMessages = messages;
    Alert.alert(
      'Vider cette discussion ?',
      'Les messages seront supprimés de tes appareils. Les autres participants les conserveront.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Vider',
          style: 'destructive',
          onPress: () => commitClearConversation(currentMessages),
        },
      ],
    );
  };

  const commitDeleteConversation = (currentConversation: Conversation) => {
    void queueConversationMutation(currentConversation.id, 'delete')
      .then(() => {
        wakeSync();
        setMessages([]);
        setConversation({
          ...currentConversation,
          isDeleted: true,
          clearedBeforeSeq: Math.max(
            currentConversation.clearedBeforeSeq,
            currentConversation.lastMessageSeq,
          ),
          unreadCount: 0,
          lastMessage: null,
          lastMessageAt: null,
          lastMessageSenderId: null,
          isPinned: false,
          pinnedAt: null,
        });
        setToastMessage('Discussion supprimée.');
        if (!split) router.back();
      })
      .catch((error: unknown) => {
        setErrorMessage(getApiErrorMessage(error, 'Impossible de supprimer cette discussion.'));
      });
  };

  const deleteConversation = () => {
    if (!conversation) return;
    const currentConversation = conversation;
    Alert.alert(
      'Supprimer cette discussion ?',
      'Elle disparaîtra de ta liste et réapparaîtra si un nouveau message arrive.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Supprimer',
          style: 'destructive',
          onPress: () => commitDeleteConversation(currentConversation),
        },
      ],
    );
  };

  const commitPeerBlockChange = async (
    blocked: boolean,
    currentConversation: Conversation,
    peerUserId: string,
    peerName: string,
    token: string,
  ): Promise<boolean> => {
    try {
      if (blocked) await blocksApi.block(peerUserId, token);
      else await blocksApi.unblock(peerUserId, token);
      setPeerBlocked(blocked);
      setErrorMessage('');
      if (user?.id) {
        await updateBlockedContactCache(
          user.id,
          peerUserId,
          blocked,
          blocked
            ? {
                userId: peerUserId,
                displayName: peerName,
                avatarUrl: currentConversation.avatarUrl,
              }
            : undefined,
        );
      }
      setToastMessage(blocked ? `${peerName} bloqué` : `${peerName} débloqué`);
      return true;
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, blocked
        ? 'Impossible de bloquer ce contact.'
        : 'Impossible de débloquer ce contact.'));
      return false;
    }
  };

  const requestPeerBlockChange = (blocked: boolean) => {
    const currentConversation = conversation;
    if (!currentConversation || currentConversation.type !== 'direct' || !currentConversation.peerUserId || !accessToken) return;
    const peerUserId = currentConversation.peerUserId;
    if (isOnline === false) {
      setErrorMessage('Connecte-toi à Internet pour modifier un blocage.');
      return;
    }
    const peerName = currentConversation.title;
    Alert.alert(
      blocked ? `Bloquer ${peerName} ?` : `Débloquer ${peerName} ?`,
      blocked
        ? 'Tu ne recevras plus ses messages. Les appels ne sont pas disponibles dans cette version.'
        : 'Cette personne pourra de nouveau t’envoyer des messages.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: blocked ? 'Bloquer' : 'Débloquer',
          ...(blocked ? { style: 'destructive' as const } : {}),
          onPress: () => commitPeerBlockChange(
            blocked,
            currentConversation,
            peerUserId,
            peerName,
            accessToken,
          ),
        },
      ],
    );
  };

  const openConversationOptions = () => {
    if (conversationOptionsStepRef.current !== 'closed') return;
    NativeKeyboard.dismiss();
    conversationOptionsStepRef.current = 'menu';
    setConversationOptionsStep('menu');
  };

  const closeConversationOptions = () => {
    if (conversationOptionsStepRef.current === 'closed') return false;
    NativeKeyboard.dismiss();
    conversationOptionsStepRef.current = 'closed';
    setConversationOptionsStep('closed');
    return true;
  };

  const moveConversationOptions = (
    expected: ConversationOptionsStep,
    next: ConversationOptionsStep,
  ) => {
    if (conversationOptionsStepRef.current !== expected) return false;
    NativeKeyboard.dismiss();
    conversationOptionsStepRef.current = next;
    setConversationOptionsStep(next);
    return true;
  };

  const beginOptionsBlockChange = (from: 'menu' | 'contact') => {
    const currentConversation = conversation;
    if (!currentConversation || currentConversation.type !== 'direct' || !currentConversation.peerUserId || !accessToken) {
      closeConversationOptions();
      return;
    }
    if (isOnline === false) {
      closeConversationOptions();
      setErrorMessage('Connecte-toi à Internet pour modifier un blocage.');
      return;
    }
    if (moveConversationOptions(from, 'block')) {
      setOptionsBlockTarget(!peerBlocked);
    }
  };

  const beginClearConfirmation = () => {
    if (!moveConversationOptions('menu', 'clear')) return;
    clearConfirmationMessages.current = messages;
  };

  const confirmClearFromOptions = () => {
    if (conversationOptionsStepRef.current !== 'clear' || !closeConversationOptions()) return;
    commitClearConversation(clearConfirmationMessages.current);
  };

  const confirmBlockFromOptions = () => {
    if (conversationOptionsStepRef.current !== 'block') return;
    const currentConversation = conversation;
    const token = accessToken;
    if (!closeConversationOptions()) return;
    if (!currentConversation || currentConversation.type !== 'direct' || !currentConversation.peerUserId || !token) return;
    commitPeerBlockChange(
      optionsBlockTarget,
      currentConversation,
      currentConversation.peerUserId,
      currentConversation.title,
      token,
    );
  };

  const confirmDeleteFromOptions = () => {
    if (conversationOptionsStepRef.current !== 'delete') return;
    const currentConversation = conversation;
    if (!closeConversationOptions() || !currentConversation) return;
    commitDeleteConversation(currentConversation);
  };

  const showMessageActions = (message: ConversationMessage) => {
    if (message.deletedForAll) return;
    setMessageMenu(message);
    const saveableMedia = viewerMedia.filter((item) => item.messageId === message.id);
    const options = [
      { text: 'Répondre', onPress: () => setReplyingTo(message) },
      ...(saveableMedia.length ? [{
        text: i18n.t('chats:gallery.save'),
        onPress: () => {
          if (saveableMedia.length === 1) {
            beginGallerySave(saveableMedia[0]);
            return;
          }
          Alert.alert(
            i18n.t('chats:gallery.choose'),
            undefined,
            [
              ...saveableMedia.map((media, index) => ({
                text: i18n.t(media.kind === 'video' ? 'chats:gallery.video' : 'chats:gallery.photo', { count: index + 1 }),
                onPress: () => beginGallerySave(media),
              })),
              { text: i18n.t('common:actions.cancel'), style: 'cancel' as const },
            ],
          );
        },
      }] : []),
      ...(message.text.trim() ? [{
        text: 'Copier',
        onPress: () => {
          void Clipboard.setStringAsync(message.text).catch((error: unknown) => {
            console.warn('Impossible de copier le message.', error);
            setErrorMessage('Impossible de copier ce message.');
          });
        },
      }] : []),
      ...(message.text.trim() ? [{
        text: 'Transférer',
        onPress: () => {
          void Share.share({ message: message.text }).catch((error: unknown) => {
            console.warn('Impossible de transférer le message.', error);
          });
        },
      }] : []),
      { text: 'Réagir', onPress: openEmojiPanel },
      {
        text: 'Sélectionner',
        onPress: () => setSelectedMessageIds(new Set([message.id])),
      },
      {
        text: 'Supprimer',
        style: 'destructive' as const,
        onPress: () => presentDeleteScopeChoices([message]),
      },
      { text: 'Annuler', style: 'cancel' as const },
    ];
    Alert.alert('Message', undefined, options);
  };

  const removeMessage = (message: ConversationMessage) => {
    if (message.status === 'sending' || message.status === 'failed') {
      void commitMessageDeletion([message], 'me');
    } else {
      presentDeleteScopeChoices([message]);
    }
  };

  const retryMessage = (message: ConversationMessage) => {
    if (message.pendingAudio || message.pendingImages?.length || message.pendingVideo || message.pendingDocument) {
      const retrying = { ...message, status: 'sending' as const };
      void enqueueMessage(retrying, 0, 0).then(() => {
        setMessages((current) => current.map((item) => item.id === message.id ? retrying : item));
        wakeSync();
      }).catch((error: unknown) => {
        console.error('Impossible de remettre le média dans la file d’envoi.', error);
        setErrorMessage('Impossible de relancer ce média.');
      });
      return;
    }
    void sendMessage(message);
  };

  const selectAttachment = async (source: 'library' | 'camera') => {
    try {
      if (Platform.OS !== 'web') {
        const permission = source === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          Alert.alert(
            source === 'camera' ? 'Autoriser la caméra' : 'Autoriser les photos',
            source === 'camera'
              ? 'Autorise l’accès à la caméra pour prendre une photo à envoyer.'
              : 'Autorise l’accès aux photos pour choisir des images à envoyer.',
            [
              { text: 'Ouvrir les réglages', onPress: () => {
                void Linking.openSettings().catch((error: unknown) => {
                  console.warn('Impossible d’ouvrir les réglages des photos.', error);
                  setErrorMessage('Ouvre les réglages de ton appareil pour autoriser les photos.');
                });
              } },
              { text: 'Annuler', style: 'cancel' },
            ],
          );
          return;
        }
      }
      const result = source === 'camera'
        ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1, allowsEditing: false })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            quality: 1,
            allowsEditing: false,
            allowsMultipleSelection: true,
            selectionLimit: 10,
            orderedSelection: true,
          });
      if (result.canceled) return;
      const photos = result.assets.slice(0, 10).filter((asset) => asset.type !== 'video');
      if (!photos.length) return;
      clearPhotoSelection();
      setSelectedPhotos(photos);
      setPhotoCaption('');
      setPhotoTransforms({});
      setPhotoPreviewVisible(true);
    } catch (error) {
      console.error('Impossible d’ouvrir le sélecteur de photos.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir les photos.'));
    }
  };

  const selectVideoAttachment = async (source: 'library' | 'camera') => {
    try {
      if (Platform.OS !== 'web') {
        const permission = source === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          Alert.alert(
            source === 'camera' ? 'Autoriser la caméra' : 'Autoriser les vidéos',
            source === 'camera'
              ? 'Autorise l’accès à la caméra pour filmer une vidéo à envoyer.'
              : 'Autorise l’accès aux vidéos pour choisir un fichier à envoyer.',
            [
              { text: 'Ouvrir les réglages', onPress: () => {
                void Linking.openSettings().catch((error: unknown) => {
                  console.warn('Impossible d’ouvrir les réglages des vidéos.', error);
                  setErrorMessage('Ouvre les réglages de ton appareil pour autoriser les vidéos.');
                });
              } },
              { text: 'Annuler', style: 'cancel' },
            ],
          );
          return;
        }
      }
      const result = source === 'camera'
        ? await ImagePicker.launchCameraAsync({ mediaTypes: ['videos'], videoMaxDuration: 180, allowsEditing: false })
        : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['videos'], allowsMultipleSelection: false });
      if (result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      const durationSeconds = asset.duration == null ? 0 : Math.ceil(asset.duration / 1000);
      if (durationSeconds < 1 || durationSeconds > 180) {
        setErrorMessage('La vidéo doit durer trois minutes ou moins et avoir une durée lisible.');
        return;
      }
      const fileName = asset.fileName ?? `video-${Crypto.randomUUID()}.mp4`;
      const extension = fileName.split('.').pop()?.toLowerCase();
      const supportedTypes = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
      const mimeType = supportedTypes.includes(asset.mimeType as typeof supportedTypes[number])
        ? asset.mimeType as typeof supportedTypes[number]
        : extension === 'mov' ? 'video/quicktime'
          : extension === 'webm' ? 'video/webm'
            : extension === 'mp4' ? 'video/mp4'
              : undefined;
      if (!mimeType) {
        setErrorMessage('Format vidéo non pris en charge. Choisis un fichier MP4, MOV ou WebM.');
        return;
      }
      let size = asset.fileSize;
      if (size == null) {
        if (Platform.OS === 'web') {
          const response = await fetchSessionResource(asset.uri);
          if (!response.ok) throw new Error('Impossible de lire la vidéo sélectionnée.');
          size = (await response.blob()).size;
        } else {
          size = new ExpoFile(asset.uri).size ?? 0;
        }
      }
      if (size <= 0 || size > 64 * 1024 * 1024) {
        setErrorMessage('La vidéo doit peser 64 Mo ou moins.');
        return;
      }
      const thumbnail = await createVideoThumbnail(asset.uri);
      setVideoDraft({
        asset,
        thumbnailUri: thumbnail.uri,
        mimeType,
        fileName,
        size,
        width: asset.width || thumbnail.width,
        height: asset.height || thumbnail.height,
        durationSeconds,
      });
      setVideoCaption('');
      setVideoPreviewVisible(true);
      setErrorMessage('');
    } catch (error) {
      console.error('Impossible de sélectionner cette vidéo.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible de préparer cette vidéo.'));
    }
  };

  const clearVideoSelection = useCallback(() => {
    if (videoDraft?.thumbnailUri) {
      if (Platform.OS === 'web') URL.revokeObjectURL(videoDraft.thumbnailUri);
      else {
        const thumbnail = new ExpoFile(videoDraft.thumbnailUri);
        if (thumbnail.exists) {
          try {
            thumbnail.delete();
          } catch (error) {
            console.warn('Impossible de supprimer la miniature temporaire.', error);
          }
        }
      }
    }
    setVideoDraft(undefined);
    setVideoCaption('');
    setVideoPreviewVisible(false);
  }, [videoDraft]);

  const sendVideoDraft = async () => {
    if (peerBlocked && conversation?.type === 'direct') return;
    if (!conversationId || !user?.id || !videoDraft || sendingVideo) return;
    setSendingVideo(true);
    setErrorMessage('');
    const messageId = Crypto.randomUUID();
    let pendingVideo: NonNullable<ConversationMessage['pendingVideo']> | undefined;
    try {
      const uri = await persistPendingVideo(messageId, videoDraft.fileName, videoDraft.asset.uri);
      pendingVideo = {
        uri,
        thumbnailUri: '',
        mimeType: videoDraft.mimeType,
        fileName: videoDraft.fileName,
        size: videoDraft.size,
        width: videoDraft.width,
        height: videoDraft.height,
        durationSeconds: videoDraft.durationSeconds,
      };
      const thumbnailUri = await persistPendingImage(messageId, 100, videoDraft.thumbnailUri);
      pendingVideo.thumbnailUri = thumbnailUri;
      const source = await getPendingVideoSource(uri);
      if (source.size <= 0 || source.size > 64 * 1024 * 1024) {
        throw new Error('La vidéo doit peser 64 Mo ou moins.');
      }
      pendingVideo.size = source.size;
      const optimistic: ConversationMessage = {
        id: messageId,
        conversationId,
        senderId: user.id,
        text: videoCaption.trim(),
        type: 'video',
        media: [],
        pendingVideo,
        createdAt: new Date().toISOString(),
        status: 'sending',
        reactions: [],
        replyTo: replyingTo
          ? { id: replyingTo.id, text: replyingTo.text, senderId: replyingTo.senderId }
          : null,
        storyPreview: null,
      };
      await enqueueMessage(optimistic);
      setMessages((current) => mergeMessages(current, [optimistic]));
      setReplyingTo(undefined);
      clearVideoSelection();
      scrollToLatest();
      wakeSync();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      if (pendingVideo) {
        await removePendingVideo(pendingVideo).catch((cleanupError: unknown) => {
          console.error('Impossible de supprimer la vidéo qui n’a pas été mise en file.', cleanupError);
        });
      }
      console.error('Impossible de préparer la vidéo.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible de préparer la vidéo.'));
    } finally {
      setSendingVideo(false);
    }
  };

  const selectDocument = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        copyToCacheDirectory: true,
        multiple: false,
        base64: false,
      });
      if (result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      const fileName = asset.name.trim();
      const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
      if (dangerousDocumentExtensions.has(extension)) {
        setErrorMessage('Ce type de fichier peut être dangereux et ne peut pas être envoyé.');
        return;
      }
      const mimeType = supportedDocuments[extension];
      if (!mimeType) {
        setErrorMessage('Format non pris en charge. Envoie un PDF, Word, Excel, PowerPoint, TXT, CSV ou ZIP.');
        return;
      }
      if (!fileName || fileName.length > 255) {
        setErrorMessage('Le nom du document doit contenir au maximum 255 caractères.');
        return;
      }
      let size = asset.size ?? asset.file?.size;
      if (size == null) {
        if (Platform.OS === 'web') {
          const response = await fetchSessionResource(asset.uri);
          if (!response.ok) throw new Error('Impossible de lire le document sélectionné.');
          size = (await response.blob()).size;
        } else {
          size = new ExpoFile(asset.uri).size ?? 0;
        }
      }
      if (size <= 0) {
        setErrorMessage('Le document sélectionné est vide.');
        return;
      }
      if (size > 50 * 1024 * 1024) {
        setErrorMessage('Le document doit peser 50 Mo ou moins.');
        return;
      }
      setDocumentDraft({ sourceUri: asset.uri, mimeType, fileName, size });
      setDocumentCaption('');
      setDocumentPreviewVisible(true);
      setErrorMessage('');
    } catch (error) {
      console.error('Impossible de sélectionner ce document.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir le sélecteur de documents.'));
    }
  };

  const clearDocumentSelection = useCallback(() => {
    if (Platform.OS === 'web' && documentDraft?.sourceUri.startsWith('blob:')) {
      URL.revokeObjectURL(documentDraft.sourceUri);
    }
    setDocumentDraft(undefined);
    setDocumentCaption('');
    setDocumentPreviewVisible(false);
  }, [documentDraft]);

  const sendDocumentDraft = async () => {
    if (peerBlocked && conversation?.type === 'direct') return;
    if (!conversationId || !user?.id || !documentDraft || sendingDocument) return;
    setSendingDocument(true);
    setErrorMessage('');
    const messageId = Crypto.randomUUID();
    let pendingDocument: NonNullable<ConversationMessage['pendingDocument']> | undefined;
    try {
      const uri = await persistPendingDocument(messageId, documentDraft.fileName, documentDraft.sourceUri);
      pendingDocument = {
        uri,
        mimeType: documentDraft.mimeType,
        fileName: documentDraft.fileName,
        size: documentDraft.size,
      };
      const source = await getPendingDocumentSource(uri);
      if (source.size <= 0 || source.size > 50 * 1024 * 1024) {
        throw new Error('Le document doit peser 50 Mo ou moins.');
      }
      pendingDocument.size = source.size;
      const optimistic: ConversationMessage = {
        id: messageId,
        conversationId,
        senderId: user.id,
        text: documentCaption.trim(),
        type: 'document',
        media: [],
        pendingDocument,
        createdAt: new Date().toISOString(),
        status: 'sending',
        reactions: [],
        replyTo: replyingTo
          ? { id: replyingTo.id, text: replyingTo.text, senderId: replyingTo.senderId }
          : null,
        storyPreview: null,
      };
      await enqueueMessage(optimistic);
      setMessages((current) => mergeMessages(current, [optimistic]));
      setReplyingTo(undefined);
      clearDocumentSelection();
      scrollToLatest();
      wakeSync();
    } catch (error) {
      if (pendingDocument) {
        await removePendingDocument(pendingDocument).catch((cleanupError: unknown) => {
          console.error('Impossible de supprimer le document qui n’a pas été mis en file.', cleanupError);
        });
      }
      console.error('Impossible de préparer le document.', error);
      setErrorMessage(getApiErrorMessage(error, 'Impossible de préparer le document.'));
    } finally {
      setSendingDocument(false);
    }
  };

  const sendSelectedPhotos = async () => {
    if (peerBlocked && conversation?.type === 'direct') return;
    if (!conversationId || !user?.id || !selectedPhotos.length || sendingPhotos) return;
    setSendingPhotos(true);
    setErrorMessage('');
    const messageId = Crypto.randomUUID();
    const pendingImages: NonNullable<ConversationMessage['pendingImages']> = [];
    try {
      for (const [index, asset] of selectedPhotos.entries()) {
        const transform = photoTransforms[asset.uri] ?? { rotation: 0, crop: false };
        const actions: Parameters<typeof manipulateAsync>[1] = [];
        let cropSize: number | undefined;
        if (transform.crop && asset.width > 0 && asset.height > 0) {
          cropSize = Math.min(asset.width, asset.height);
          actions.push({
            crop: {
              originX: Math.round((asset.width - cropSize) / 2),
              originY: Math.round((asset.height - cropSize) / 2),
              width: cropSize,
              height: cropSize,
            },
          });
        }
        if (transform.rotation) actions.push({ rotate: transform.rotation });
        const sourceWidth = cropSize ?? asset.width;
        const sourceHeight = cropSize ?? asset.height;
        const rotatedWidth = Math.abs(transform.rotation % 180) === 90 ? sourceHeight : sourceWidth;
        const rotatedHeight = Math.abs(transform.rotation % 180) === 90 ? sourceWidth : sourceHeight;
        const maxDimension = photoQualityHD ? 2560 : 1600;
        if (Math.max(rotatedWidth, rotatedHeight) > maxDimension) {
          actions.push(rotatedWidth >= rotatedHeight
            ? { resize: { width: maxDimension } }
            : { resize: { height: maxDimension } });
        }
        const prepared = await manipulateAsync(asset.uri, actions, {
          compress: photoQualityHD ? 0.92 : 0.8,
          format: SaveFormat.JPEG,
        });
        let pendingUri: string | undefined;
        try {
          pendingUri = await persistPendingImage(messageId, index, prepared.uri);
          const source = await getPendingImageSource(pendingUri);
          if (source.size > 16 * 1024 * 1024) {
            throw new Error('Une photo dépasse la limite de 16 Mo, même après compression.');
          }
          pendingImages.push({
            uri: pendingUri,
            mimeType: 'image/jpeg',
            fileName: `photo-${messageId}-${index + 1}.jpg`,
            size: source.size,
            width: prepared.width,
            height: prepared.height,
          });
          pendingUri = undefined;
        } finally {
          if (pendingUri) {
            await removePendingImage(pendingUri).catch((error: unknown) => {
              console.error('Impossible de nettoyer une photo non mise en file.', error);
            });
          }
          if (Platform.OS === 'web') URL.revokeObjectURL(prepared.uri);
        }
      }
      const optimistic: ConversationMessage = {
        id: messageId,
        conversationId,
        senderId: user.id,
        text: photoCaption.trim(),
        type: selectedPhotos.length > 1 ? 'album' : 'image',
        media: [],
        pendingImages,
        createdAt: new Date().toISOString(),
        status: 'sending',
        reactions: [],
        replyTo: replyingTo
          ? { id: replyingTo.id, text: replyingTo.text, senderId: replyingTo.senderId }
          : null,
        storyPreview: null,
      };
      await enqueueMessage(optimistic);
      setMessages((current) => mergeMessages(current, [optimistic]));
      setReplyingTo(undefined);
      clearPhotoSelection();
      scrollToLatest();
      wakeSync();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      for (const media of pendingImages) {
        await removePendingImage(media.uri).catch((cleanupError: unknown) => {
          console.error('Impossible de supprimer une photo non mise en file.', cleanupError);
        });
      }
      console.error('Impossible de préparer l’album photo.', error);
      setErrorMessage(error instanceof Error ? error.message : 'Impossible de préparer les photos.');
    } finally {
      setSendingPhotos(false);
    }
  };

  const sendReaction = async (emoji: ReactionEmoji) => {
    if (peerBlocked && conversation?.type === 'direct') {
      setMessageMenu(undefined);
      setInputMode('none');
      return;
    }
    if (messageMenu && conversationId && accessToken) {
      try {
        const result = await conversationApi.reactToMessage(conversationId, messageMenu.id, emoji, accessToken);
        setMessages((current) => current.map((message) =>
          message.id === messageMenu.id ? { ...message, reactions: result.reactions } : message,
        ));
      } catch (error) {
        setErrorMessage(getApiErrorMessage(error, 'Impossible d’ajouter cette réaction.'));
      }
    }
    setMessageMenu(undefined);
    setInputMode('none');
  };

  const openDocumentInMediaTab = async (document: ConversationDocument) => {
    let temporaryUri: string | undefined;
    try {
      let uri: string;
      if (document.pendingUri) {
        const pending = await getPendingDocumentSource(document.pendingUri);
        uri = pending.blob ? URL.createObjectURL(pending.blob) : pending.uri;
        if (uri.startsWith('blob:')) temporaryUri = uri;
      } else {
        if (!accessToken || !document.mediaId) throw new Error('Document indisponible.');
        let cached = await getCachedMedia(`document:${document.mediaId}`);
        if (!cached) {
          if (!isOnline) throw new Error('Document non téléchargé sur cet appareil.');
          const signed = await conversationApi.getMediaUrl(document.mediaId, accessToken);
          cached = await cacheMedia(`document:${document.mediaId}`, signed.mediaUrl, document.fileName);
        }
        uri = cached.uri;
      }
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: document.mimeType, dialogTitle: document.fileName });
      } else if (Platform.OS === 'web') {
        await Linking.openURL(uri);
      } else {
        throw new Error('Aucune application disponible pour ouvrir ou partager ce document.');
      }
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, 'Impossible d’ouvrir ce document.'));
    } finally {
      if (temporaryUri) URL.revokeObjectURL(temporaryUri);
    }
  };

  const toggleSelectedMessage = (messageId: string) => {
    if (!selectedMessageIds.has(messageId) && selectedMessageIds.size >= 100) {
      setErrorMessage('Tu peux sélectionner au maximum 100 messages à la fois.');
      return;
    }
    setSelectedMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const copySelectedMessages = async () => {
    const text = selectedMessages.map((message) => message.text.trim()).filter(Boolean).join('\n');
    if (!text) {
      setErrorMessage('La sélection ne contient aucun texte à copier.');
      return;
    }
    try {
      await Clipboard.setStringAsync(text);
      setSelectedMessageIds(new Set());
    } catch (error) {
      console.warn('Impossible de copier les messages sélectionnés.', error);
      setErrorMessage('Impossible de copier les messages sélectionnés.');
    }
  };

  const shareSelectedMessages = () => {
    const text = selectedMessages.map((message) => message.text.trim()).filter(Boolean).join('\n');
    if (!text) {
      setErrorMessage('La sélection ne contient aucun texte à transférer.');
      return;
    }
    void Share.share({ message: text }).then(() => {
      setSelectedMessageIds(new Set());
    }).catch((error: unknown) => {
      console.warn('Impossible de transférer les messages sélectionnés.', error);
      setErrorMessage('Impossible de transférer les messages sélectionnés.');
    });
  };

  const renderRow = ({ item }: { item: TimelineRow }) => {
    if (item.kind === 'date') {
      return (
        <View style={{ transform: [{ scaleY: -1 }] }}>
          <View style={{ alignItems: 'center', paddingVertical: spacing.md }}>
            <Text style={{
              paddingHorizontal: spacing.md,
              paddingVertical: 5,
              borderRadius: radii.pill,
              overflow: 'hidden',
              color: colors.mutedText,
              backgroundColor: colors.surface,
              fontFamily: 'Inter_500Medium',
              fontSize: typography.caption,
            }}>
              {item.label}
            </Text>
          </View>
        </View>
      );
    }
    if (item.kind === 'system') {
      const systemLabel = item.action && item.actorName
        ? t(
            item.action === 'changed' ? 'system.avatarChanged' : 'system.avatarRemoved',
            { actor: item.actorName },
          )
        : item.label;
      return (
        <View style={{ transform: [{ scaleY: -1 }], alignItems: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.lg }}>
          <Text accessibilityRole="text" style={{
            paddingHorizontal: spacing.md,
            paddingVertical: 6,
            borderRadius: radii.pill,
            overflow: 'hidden',
            color: colors.mutedText,
            backgroundColor: colors.surface,
            fontSize: typography.caption,
            textAlign: 'center',
          }}>
            {systemLabel}
          </Text>
        </View>
      );
    }
    const mine = item.message.senderId === user?.id;
    const senderName = item.message.senderId === user?.id
      ? user?.displayName
      : groupParticipantNames[item.message.senderId];
    const senderIsVerified = item.message.senderId === user?.id
      ? user?.isVerified ?? false
      : conversation?.type === 'group'
        ? groupParticipantVerified[item.message.senderId] ?? false
        : conversation?.peerIsVerified ?? false;
    return (
      <View style={{
        paddingHorizontal: spacing.lg,
        paddingVertical: selectedMessageIds.has(item.message.id) ? spacing.xs : 0,
        backgroundColor: selectedMessageIds.has(item.message.id) ? colors.primarySoft : 'transparent',
        transform: [{ scaleY: -1 }],
      }}>
        {conversation?.type === 'group' && !item.groupedWithNewer && senderName ? (
          <Username
            name={senderName}
            isVerified={item.message.senderId === user?.id
              ? user?.isVerified
              : groupParticipantVerified[item.message.senderId]}
            fontSize={typography.caption}
            style={{
              alignSelf: mine ? 'flex-end' : 'flex-start',
              marginHorizontal: spacing.sm,
              marginBottom: 2,
            }}
            textStyle={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}
          />
        ) : null}
        <MessageBubble
          message={item.message}
          mine={mine}
          groupedWithNewer={item.groupedWithNewer}
          groupedWithOlder={item.groupedWithOlder}
          selected={selectedMessageIds.has(item.message.id)}
          selectionMode={selectedMessageIds.size > 0}
          senderName={conversation?.type === 'group' ? senderName ?? 'Membre' : conversation?.title ?? 'Contact'}
          senderIsVerified={senderIsVerified}
          deletedLabel={item.message.deletedByUserId === user?.id
            ? 'Tu as supprimé ce message'
            : conversation?.type === 'group' && item.message.deletedByUserId
              ? 'Un admin a supprimé ce message'
              : 'Ce message a été supprimé'}
          onReply={() => setReplyingTo(item.message)}
          onContextMenu={() => showMessageActions(item.message)}
          onLongPress={() => {
            if (selectedMessageIds.size) return;
            setSelectedMessageIds(new Set([item.message.id]));
            NativeKeyboard.dismiss();
            void Haptics.selectionAsync().catch((error: unknown) => {
              console.warn('Retour haptique indisponible.', error);
            });
          }}
          onSelect={() => {
            if (!item.message.deletedForAll) toggleSelectedMessage(item.message.id);
          }}
          onRetry={() => retryMessage(item.message)}
          onDelete={() => void removeMessage(item.message)}
          avatarUri={conversation?.avatarUrl}
          audioPlaying={activeAudioId === item.message.id && audioPlayerStatus.playing}
          audioProgress={activeAudioId === item.message.id && audioPlayerStatus.duration > 0
            ? audioPlayerStatus.currentTime / audioPlayerStatus.duration
            : 0}
          audioPosition={activeAudioId === item.message.id ? audioPlayerStatus.currentTime : 0}
          playbackRate={playbackRate}
          onAudioPress={() => void playAudioMessage(item.message)}
          onPlaybackRatePress={changePlaybackRate}
          uploadProgress={uploadingMessageId === item.message.id ? currentUploadProgress : null}
          onCancelUpload={() => cancelQueuedUpload(item.message.id)}
          onOpenMedia={openMediaViewer}
        />
        {selectedMessageIds.has(item.message.id) ? (
          <Animated.View
            entering={FadeIn.duration(150)}
            pointerEvents="none"
            style={{
              position: 'absolute',
              top: 12,
              ...(mine ? { right: spacing.xs } : { left: spacing.xs }),
              width: 22,
              height: 22,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: radii.pill,
              backgroundColor: colors.primary,
            }}
          >
            <AppIcon name="check" size={14} color={colors.onPrimary} />
          </Animated.View>
        ) : null}
        {item.message.reactions.length ? (
          <View style={{ alignSelf: mine ? 'flex-end' : 'flex-start', flexDirection: 'row', gap: 4, marginTop: -3, marginHorizontal: spacing.md }}>
            {[...new Set(item.message.reactions.map((reaction) => reaction.emoji))].map((emoji) => {
              const reactionsForEmoji = item.message.reactions.filter((reaction) => reaction.emoji === emoji);
              return (
                <Pressable
                  key={emoji}
                  accessibilityRole="button"
                  accessibilityLabel={`${emoji}, ${reactionsForEmoji.length} réactions`}
                  onPress={() => {
                    setMessageMenu(item.message);
                    openEmojiPanel();
                  }}
                  style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radii.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border }}
                >
                  <Text style={{ color: colors.text, fontSize: typography.caption }}>
                    {emoji} {reactionsForEmoji.length}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  if (!conversationId) {
    return (
      <EmptyState
        title="Bienvenue sur mboa"
        description="Choisis une discussion pour retrouver tes messages ici."
        icon="sparkles"
      />
    );
  }

  const presenceLabels = {
    todayAt: (time: string) => i18n.t('chats:presence.seenTodayAt', { time }),
    yesterdayAt: (time: string) => i18n.t('chats:presence.seenYesterdayAt', { time }),
    onDate: (date: string) => i18n.t('chats:presence.seenOn', { date }),
  };
  const formattedLastSeen = peerLastSeenAt
    ? formatLastSeen(peerLastSeenAt, i18n.resolvedLanguage ?? i18n.language, presenceLabels)
    : '';
  const statusText = isTyping
    ? i18n.t('chats:presence.typing')
    : isPeerOnline
        ? i18n.t('chats:conversationOptions.online')
        : formattedLastSeen || i18n.t('chats:presence.activeRecently');

  const openReportSheet = (blockAfter: boolean) => {
    if (!conversation?.peerUserId || conversation.peerUserId === user?.id) return;
    setContactVisible(false);
    closeConversationOptions();
    setReportBlockAfter(blockAfter);
    setReportReason('');
    setReportComment('');
    setReportAttachMessages(false);
    setReportSuccess(null);
    setReportError('');
    setReportPendingSubmission(null);
    setReportVisible(true);
  };

  const submitReport = async () => {
    const currentConversation = conversation;
    const token = accessToken;
    const reporterId = user?.id;
    const targetUserId = currentConversation?.peerUserId;
    if (!token || !reporterId || !targetUserId || !reportReason || reportSubmitting) return;

    const submission = reportPendingSubmission ?? {
      idempotencyKey: Crypto.randomUUID(),
      targetType: 'user' as const,
      targetId: targetUserId,
      reason: reportReason,
      comment: reportComment.trim() || null,
      conversationId: currentConversation.id,
      blockAfter: reportBlockAfter,
      attachMessages: reportAttachMessages,
      ...(reportAttachMessages ? {
        evidenceMessages: messages
          .filter((message) => !message.deletedForAll && message.status !== 'sending' && message.status !== 'failed')
          .slice(-10)
          .map((message) => ({
            id: message.id,
            senderId: message.senderId,
            text: message.text,
            createdAt: message.createdAt,
            media: (message.media ?? []).map((media) => ({
              id: media.id,
              type: media.type,
              mimeType: media.mimeType,
              fileName: media.fileName,
              caption: media.caption,
            })),
          })),
      } : {}),
      appVersion: Constants.expoConfig?.version ?? '',
      platform: Platform.OS === 'android' || Platform.OS === 'ios' ? Platform.OS : 'web',
    } satisfies ReportSubmission;
    setReportPendingSubmission(submission);
    setReportSubmitting(true);
    setReportError('');

    const queueForRetry = async () => {
      await enqueueReport({
        id: submission.idempotencyKey,
        userId: reporterId,
        submission,
        createdAt: new Date().toISOString(),
        attempts: 0,
        nextAttemptAt: 0,
      });
      wakeSync();
      setReportSuccess('queued');
    };

    try {
      if (isOnline === false) {
        await queueForRetry();
        return;
      }
      await reportsApi.create(submission, token);
      if (reportBlockAfter) {
        const blocked = await commitPeerBlockChange(
          true,
          currentConversation,
          targetUserId,
          currentConversation.title,
          token,
        );
        if (!blocked) {
          setReportSuccess('block_error');
          return;
        }
        setReportVisible(false);
        setReportSuccess('sent');
        setToastMessage(i18n.t('chats:conversationOptions.reportBlockConfirmation'));
        return;
      }
      setReportSuccess('sent');
    } catch (error) {
      const retryable = isOnline === false
        || (error instanceof ApiClientError
          && (['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED'].includes(error.code)
            || (error.status !== undefined && error.status >= 500)));
      if (retryable) {
        try {
          await queueForRetry();
        } catch (queueError) {
          setReportError(getApiErrorMessage(queueError, i18n.t('chats:conversationOptions.reportError')));
        }
      } else {
        setReportError(getApiErrorMessage(error, i18n.t('chats:conversationOptions.reportError')));
      }
    } finally {
      setReportSubmitting(false);
    }
  };

  const renderContactCard = (
    onBlockChange: () => void,
    onClose: () => void,
    onReport: () => void,
    onReportAndBlock: () => void,
  ) => (
    <>
        <Avatar
          name={conversation?.title ?? i18n.t('chats:conversationOptions.contactFallback')}
          initials={initials(conversation?.title ?? i18n.t('chats:conversationOptions.contactFallback'))}
          size={76}
          online={isPeerOnline}
          source={conversation?.avatarUrl ? { uri: conversation.avatarUrl } : undefined}
        />
        <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
          {conversation?.title ?? i18n.t('chats:conversationOptions.contactFallback')}
        </Text>
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {isPeerOnline
            ? i18n.t('chats:conversationOptions.online')
            : formattedLastSeen || i18n.t('chats:conversationOptions.onMboa')}
        </Text>
        {conversation?.type === 'direct' ? (
          <>
            <Button
              label={i18n.t(peerBlocked ? 'chats:conversationOptions.unblock' : 'chats:conversationOptions.block')}
              variant={peerBlocked ? 'primary' : 'danger'}
              disabled={isOnline === false}
              onPress={onBlockChange}
            />
            {conversation.peerUserId && conversation.peerUserId !== user?.id ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={i18n.t('chats:conversationOptions.report')}
                  onPress={onReport}
                  style={{ minHeight: 48, justifyContent: 'center', alignItems: 'center', borderRadius: radii.md, borderWidth: 1, borderColor: colors.danger }}
                >
                  <Text style={{ color: colors.danger, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                    {i18n.t('chats:conversationOptions.report')}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={i18n.t('chats:conversationOptions.reportAndBlock')}
                  onPress={onReportAndBlock}
                  style={{ minHeight: 48, justifyContent: 'center', alignItems: 'center', borderRadius: radii.md, borderWidth: 1, borderColor: colors.danger, backgroundColor: colors.danger + '12' }}
                >
                  <Text style={{ color: colors.danger, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                    {i18n.t('chats:conversationOptions.reportAndBlock')}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </>
        ) : null}
        <Button
          label={i18n.t('chats:conversationOptions.close')}
          variant="outline"
          onPress={onClose}
        />
    </>
  );

  return (
    <ChatScreenLayout
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: colors.background,
      }}
      header={(
        <View style={{
          minHeight: 64,
          flexDirection: 'row',
          alignItems: 'center',
          paddingHorizontal: spacing.md,
          gap: spacing.md,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface,
        }}>
          {!split ? (
            <AppIconButton name="back" label="Retour aux discussions" onPress={() => router.back()} />
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Ouvrir la fiche ${conversation?.type === 'group' ? 'du groupe' : 'du contact'} ${conversation?.title ?? ''}`}
            onPress={() => conversation?.type === 'group' ? setManageGroupVisible(true) : setContactVisible(true)}
            style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
          >
            {conversation ? (
              <Avatar name={conversation.title} initials={initials(conversation.title)} size={44} online={isPeerOnline} source={conversation.avatarUrl ? { uri: conversation.avatarUrl } : undefined} />
            ) : <Skeleton width={44} height={44} circle />}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Username
                name={conversation?.title ?? 'Discussion'}
                isVerified={conversation?.type === 'direct' && conversation.peerIsVerified}
                fontSize={typography.body}
                textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}
              />
              <Text accessibilityLiveRegion="polite" numberOfLines={1} style={{ color: isPeerOnline || isTyping ? colors.primary : colors.mutedText, fontSize: typography.caption }}>
                {statusText}
              </Text>
            </View>
          </Pressable>
          <AppIconButton
            name="image"
            label="Ouvrir les médias de la discussion"
            onPress={() => setMediaInfoVisible(true)}
          />
          <AppIconButton
            name="more"
            label={i18n.t('chats:conversationOptions.title')}
            onPress={() => {
              if (conversation?.type === 'direct') {
                openConversationOptions();
                return;
              }
              Alert.alert('Plus d’options', undefined, [
                {
                  text: conversation?.type === 'group' ? 'Gérer le groupe' : 'Fiche du contact',
                  onPress: () => conversation?.type === 'group'
                    ? setManageGroupVisible(true)
                    : setContactVisible(true),
                },
                { text: 'Vider la discussion', style: 'destructive', onPress: clearConversation },
                { text: 'Supprimer la discussion', style: 'destructive', onPress: deleteConversation },
                { text: 'Annuler', style: 'cancel' },
              ]);
            }}
            color={colors.text}
          />
        </View>
      )}
    >
      <View style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: colors.background,
      }}>
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.background }}>
          <AdinkraPattern opacity={0.035} />
          {isLoading ? (
            <View style={{ flex: 1, justifyContent: 'flex-end', padding: spacing.lg }}>
              <Skeleton width="72%" height={66} />
              <Skeleton width="67%" height={66} />
              <Skeleton width="78%" height={66} />
              <Skeleton width="56%" height={66} />
            </View>
          ) : errorMessage && !conversation ? (
            <EmptyState title="Discussion indisponible" description={errorMessage} icon="warning" />
          ) : (
            <>
              {selectedMessages.length ? (
                <View style={{
                  minHeight: 56,
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingHorizontal: spacing.md,
                  gap: spacing.xs,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  backgroundColor: colors.surface,
                }}>
                  <Text accessibilityLiveRegion="polite" style={{
                    flex: 1,
                    color: colors.text,
                    fontFamily: 'Inter_600SemiBold',
                    fontSize: typography.secondary,
                  }}>
                    {selectedMessages.length} sélectionné{selectedMessages.length > 1 ? 's' : ''}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Copier les messages sélectionnés"
                    onPress={() => void copySelectedMessages()}
                    style={{ minWidth: 48, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <Text style={{ color: colors.primary, fontSize: typography.caption }}>Copier</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Transférer les messages sélectionnés"
                    onPress={shareSelectedMessages}
                    style={{ minWidth: 62, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <Text style={{ color: colors.primary, fontSize: typography.caption }}>Transférer</Text>
                  </Pressable>
                  {selectedMessages.length === 1 ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Répondre au message sélectionné"
                        onPress={() => {
                          setReplyingTo(selectedMessages[0]);
                          setSelectedMessageIds(new Set());
                        }}
                        style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <AppIcon name="reply" size={19} color={colors.primary} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Autres actions sur le message sélectionné"
                        onPress={() => showMessageActions(selectedMessages[0])}
                        style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <AppIcon name="more" size={19} color={colors.primary} />
                      </Pressable>
                    </>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Supprimer les messages sélectionnés"
                    onPress={() => presentDeleteScopeChoices(selectedMessages)}
                    style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <AppIcon name="delete" size={20} color={colors.danger} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Annuler la sélection"
                    onPress={() => setSelectedMessageIds(new Set())}
                    style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <AppIcon name="close" size={18} color={colors.mutedText} />
                  </Pressable>
                </View>
              ) : null}
              <FlatList<TimelineRow>
                ref={listRef}
                style={{ flex: 1, transform: [{ scaleY: -1 }] }}
                data={timeline}
                renderItem={renderRow}
                keyExtractor={(item) => item.kind === 'message' ? item.message.id : item.id}
                onViewableItemsChanged={onViewableItemsChanged}
                viewabilityConfig={viewabilityConfig}
                onEndReached={() => void loadOlder()}
                onEndReachedThreshold={0.3}
                renderScrollComponent={Platform.OS === 'web' ? undefined : (props) => (
                  <KeyboardChatScrollView
                    {...props}
                    inverted
                    keyboardLiftBehavior="whenAtEnd"
                    extraContentPadding={chatListContentPadding}
                    onEndVisible={onChatListEndVisible}
                  />
                )}
                onScroll={onScroll}
                scrollEventThrottle={16}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                onTouchStart={(event) => {
                  listTouchStart.current = {
                    x: event.nativeEvent.pageX,
                    y: event.nativeEvent.pageY,
                  };
                }}
                onTouchEnd={(event) => {
                  const start = listTouchStart.current;
                  listTouchStart.current = null;
                  if (!start) return;
                  const moved = Math.hypot(
                    event.nativeEvent.pageX - start.x,
                    event.nativeEvent.pageY - start.y,
                  );
                  if (moved < 10) NativeKeyboard.dismiss();
                }}
                onTouchCancel={() => {
                  listTouchStart.current = null;
                }}
                contentContainerStyle={{
                  paddingTop: Platform.OS === 'web'
                    ? composerAreaHeight + spacing.md + (emojiPanelVisible ? emojiBottomAreaHeight : 0)
                    : undefined,
                  paddingBottom: spacing.md,
                }}
                ListEmptyComponent={
                  <View style={{ height: 400, alignItems: 'center', justifyContent: 'flex-end', padding: spacing.xl }}>
                    <EmptyState
                      title="Début de la discussion"
                      description="Envoie un premier message pour démarrer la conversation."
                      icon="sparkles"
                    />
                  </View>
                }
                ListHeaderComponent={
                  <View>
                    {isTyping && conversation?.type === 'direct' ? <TypingIndicator name={conversation.title} /> : null}
                    {isLoadingOlder ? (
                      <View style={{ padding: spacing.lg, alignItems: 'center' }}>
                        <Skeleton width={130} height={12} />
                      </View>
                    ) : null}
                  </View>
                }
              />
              {showScrollButton ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={newMessages ? `Descendre aux nouveaux messages, ${newMessages} nouveaux` : 'Descendre aux derniers messages'}
                  onPress={() => scrollToLatest()}
                  style={{
                    position: 'absolute',
                    right: spacing.lg,
                    bottom: spacing.lg,
                    minWidth: 44,
                    height: 44,
                    paddingHorizontal: 11,
                    borderRadius: radii.pill,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: colors.surface,
                    borderWidth: 1,
                    borderColor: colors.border,
                    elevation: 3,
                  }}
                >
                  <Text style={{ color: colors.primary, fontSize: 20 }}>↓{newMessages ? ` ${newMessages}` : ''}</Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
        <ChatKeyboardStickyView offset={{ closed: -insets.bottom, opened: 0 }}>
          <View
            onLayout={(event) => {
              const height = event.nativeEvent.layout.height;
              setComposerAreaHeight((current) => current === height ? current : height);
            }}
            style={{ backgroundColor: colors.surface }}
          >
            {replyingTo ? (
              <View style={{
                minHeight: 56,
                flexDirection: 'row',
                alignItems: 'center',
                paddingHorizontal: spacing.lg,
                gap: spacing.md,
                backgroundColor: colors.surface,
                borderTopWidth: 1,
                borderTopColor: colors.border,
              }}>
                <View style={{ flex: 1, borderLeftWidth: 3, borderLeftColor: colors.primary, paddingLeft: spacing.sm }}>
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                    Réponse à {replyingTo.senderId === user?.id ? 'toi' : conversation?.title}
                  </Text>
                  <Text numberOfLines={1} style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                    {replyingTo.deletedForAll ? 'Message supprimé' : replyingTo.text}
                  </Text>
                </View>
                <Pressable accessibilityRole="button" accessibilityLabel="Annuler la réponse" onPress={() => setReplyingTo(undefined)} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                  <AppIcon name="close" size={20} color={colors.mutedText} />
                </Pressable>
              </View>
            ) : null}
            {recordingVoice && !peerBlocked ? (
              <View style={{
                minHeight: 56,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: spacing.lg,
                gap: spacing.md,
                backgroundColor: colors.surface,
                borderTopWidth: 1,
                borderTopColor: colors.border,
              }}>
                {recordingLocked ? (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={recordingPaused ? 'Reprendre le vocal' : 'Mettre le vocal en pause'}
                      onPress={() => {
                        if (recordingPaused) audioRecorder.record();
                        else audioRecorder.pause();
                        setRecordingPaused((paused) => !paused);
                      }}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <AppIcon name={recordingPaused ? 'play' : 'pause'} size={20} color={colors.primary} />
                    </Pressable>
                    <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                      <RNAnimated.View style={{ opacity: recordingPulse }}>
                        <AppIcon name="microphone" size={16} color={colors.danger} />
                      </RNAnimated.View>
                      <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                        {formatAudioTime(recorderStatus.durationMillis / 1000)}
                      </Text>
                      <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                        {recordingPaused ? 'En pause' : 'Enregistrement'}
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Supprimer le vocal"
                      onPress={() => void cancelVoiceRecording()}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <AppIcon name="delete" size={20} color={colors.danger} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Envoyer le message vocal"
                      onPress={() => void finishVoiceRecording()}
                      style={{ width: 46, height: 46, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: colors.primary }}
                    >
                      <AppIcon name="send" size={19} color={colors.onPrimary} />
                    </Pressable>
                  </>
                ) : (
                  <>
                    <RNAnimated.View style={{ opacity: recordingPulse }}>
                      <AppIcon name="microphone" size={16} color={colors.danger} />
                    </RNAnimated.View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                        {formatAudioTime(recorderStatus.durationMillis / 1000)} · Glisse à gauche pour annuler, vers le haut pour verrouiller
                      </Text>
                      <View accessibilityLabel="Niveau sonore du vocal" style={{ height: 20, flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                        {makeWaveform(recordingSamples.slice(-40)).map((value, index) => (
                          <View key={index} style={{ flex: 1, height: Math.max(3, Math.round(value * 17)), borderRadius: radii.pill, backgroundColor: colors.primary }} />
                        ))}
                      </View>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Annuler l’enregistrement"
                      onPress={() => void cancelVoiceRecording()}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <AppIcon name="delete" size={20} color={colors.danger} />
                    </Pressable>
                  </>
                )}
              </View>
            ) : null}
            {selectedMessages.length ? (
              <View
                style={{
                  minHeight: 69,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.sm,
                  gap: spacing.md,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  backgroundColor: colors.surface,
                }}
              >
                <Text style={{ flex: 1, color: colors.mutedText, fontSize: typography.caption }}>
                  Mode sélection · {selectedMessages.length} message{selectedMessages.length > 1 ? 's' : ''}
                </Text>
                <Button
                  label={`Supprimer (${selectedMessages.length})`}
                  variant="danger"
                  onPress={() => presentDeleteScopeChoices(selectedMessages)}
                />
              </View>
            ) : peerBlocked && conversation?.type === 'direct' ? (
              <View
                style={{
                  minHeight: 72,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingHorizontal: spacing.lg,
                  paddingVertical: spacing.sm,
                  gap: spacing.md,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  backgroundColor: colors.surface,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                    Tu as bloqué cet utilisateur
                  </Text>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    Tu ne peux pas lui envoyer de message.
                  </Text>
                </View>
                <Button
                  label="Débloquer"
                  variant="primary"
                  disabled={isOnline === false}
                  onPress={() => requestPeerBlockChange(false)}
                />
              </View>
            ) : (
              <ChatInputBar
                inputRef={inputRef}
                value={draft}
                inputHeight={inputHeight}
                minInputHeight={minInputHeight}
                maxInputHeight={maxInputHeight}
                inputLineHeight={inputLineHeight}
                selection={inputSelection}
                emojiVisible={emojiPanelVisible}
                isLoading={isLoading}
                isRecording={recordingVoice}
                isRecordingLocked={recordingLocked}
                allowNonTextMessages={!conversation?.id.startsWith('client:')}
                onChangeText={setTypingStatus}
                onSelectionChange={setInputSelection}
                onInputFocus={() => {
                  setInputMode('keyboard');
                }}
                onInputContentSizeChange={(height) => setInputHeight(
                  Math.min(maxInputHeight, Math.max(minInputHeight, height)),
                )}
                onToggleEmoji={toggleEmojiPicker}
                onOpenAttachments={openAttachmentMenu}
                onOpenCamera={() => void selectAttachment('camera')}
                onSendPressIn={(event) => {
                  if (draft.trim()) return;
                  gestureHeldRef.current = true;
                  gestureStartRef.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
                }}
                onSendLongPress={() => {
                  if (draft.trim()) return;
                  longPressTriggeredRef.current = true;
                  void startVoiceRecording(false);
                }}
                onSendTouchMove={(event) => {
                  if (!recordingVoiceRef.current || recordingLockedRef.current || !gestureStartRef.current) return;
                  const deltaX = event.nativeEvent.pageX - gestureStartRef.current.x;
                  const deltaY = event.nativeEvent.pageY - gestureStartRef.current.y;
                  if (deltaX < -75) {
                    void cancelVoiceRecording();
                  } else if (deltaY < -75) {
                    recordingLockedRef.current = true;
                    setRecordingLocked(true);
                    gestureHeldRef.current = false;
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch((error: unknown) => {
                      console.warn('Retour haptique indisponible.', error);
                    });
                  }
                }}
                onSendPressOut={() => {
                  gestureHeldRef.current = false;
                  gestureStartRef.current = undefined;
                  if (recordingVoiceRef.current && !recordingLockedRef.current) void finishVoiceRecording();
                  if (longPressTriggeredRef.current) {
                    setTimeout(() => { longPressTriggeredRef.current = false; }, 0);
                  }
                }}
                onSend={() => {
                  if (longPressTriggeredRef.current) {
                    longPressTriggeredRef.current = false;
                    return;
                  }
                  void sendMessage();
                }}
                onStartVoiceRecording={() => {
                  if (!recordingVoiceRef.current) void startVoiceRecording(true);
                }}
              />
            )}
            <Animated.View
              pointerEvents={emojiPanelVisible ? 'auto' : 'none'}
              layout={LinearTransition.duration(200)}
              style={{
                height: emojiPanelVisible ? emojiBottomAreaHeight : 0,
                overflow: 'hidden',
                backgroundColor: colors.surface,
              }}
            >
              {emojiPanelVisible ? (
                messageMenu ? (
                  <View
                    style={{
                      height: 60,
                      flexDirection: 'row',
                      justifyContent: 'space-around',
                      padding: spacing.sm,
                      borderTopWidth: 1,
                      borderTopColor: colors.border,
                      backgroundColor: colors.surface,
                    }}
                  >
                    {quickReactions.map((emoji) => (
                      <Pressable
                        key={emoji}
                        accessibilityRole="button"
                        accessibilityLabel={`Réagir avec ${emoji}`}
                        onPress={() => void sendReaction(emoji)}
                        style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Text style={{ fontSize: 25 }}>{emoji}</Text>
                      </Pressable>
                    ))}
                  </View>
                ) : (
                  <EmojiPanel
                    keyboardOpen={emojiSearchFocused}
                    height={emojiPanelHeight}
                    onSelect={insertEmojiAtSelection}
                    onBackspace={removeTextAtSelection}
                    onSearchFocus={() => setEmojiSearchFocused(true)}
                    onSearchBlur={() => setEmojiSearchFocused(false)}
                  />
                )
              ) : null}
            </Animated.View>
          </View>
        </ChatKeyboardStickyView>
      </View>
      <Toast message={errorMessage} visible={Boolean(errorMessage)} tone="error" />
      <Toast
        message={toastMessage}
        visible={Boolean(toastMessage) && !errorMessage}
        tone="success"
        actionLabel={deletionUndoId ? 'Annuler' : undefined}
        onAction={deletionUndoId ? () => void undoDeletion() : undefined}
      />
      <BottomSheet
        visible={Boolean(deleteConfirmation)}
        title={deleteConfirmation
          ? `Supprimer ${deleteConfirmation.messages.length} message${deleteConfirmation.messages.length > 1 ? 's' : ''} ?`
          : 'Supprimer les messages ?'}
        onClose={() => setDeleteConfirmation(undefined)}
      >
        {deleteConfirmation ? (
          <>
            {deleteConfirmation.allowDeleteAll ? (
              <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                La suppression pour tous est irréversible.
              </Text>
            ) : (
              <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                Certains messages appartiennent à d’autres membres ou dépassent le délai de 2 heures. Seule la suppression pour toi est possible.
              </Text>
            )}
            {deleteConfirmation.allowDeleteAll ? (
              <Button
                label={`Supprimer pour tous${deleteConfirmation.messages.length > 1 ? ` (${deleteConfirmation.messages.length})` : ''}`}
                variant="danger"
                onPress={() => {
                  const target = deleteConfirmation.messages;
                  setDeleteConfirmation(undefined);
                  void commitMessageDeletion(target, 'all');
                }}
              />
            ) : null}
            <Button
              label={`Supprimer pour moi${deleteConfirmation.messages.length > 1 ? ` (${deleteConfirmation.messages.length})` : ''}`}
              variant="outline"
              onPress={() => {
                const target = deleteConfirmation.messages;
                setDeleteConfirmation(undefined);
                void commitMessageDeletion(target, 'me');
              }}
            />
            <Button label="Annuler" variant="outline" onPress={() => setDeleteConfirmation(undefined)} />
          </>
        ) : null}
      </BottomSheet>
      {conversation?.type === 'group' ? (
        <GroupManagementSheet
          visible={manageGroupVisible}
          conversationId={conversation.id}
          groupTitle={conversation.title}
          groupDescription={conversation.description}
          avatarUrl={conversation.avatarUrl}
          groupInfoPermission={conversation.groupInfoPermission}
          onClose={() => setManageGroupVisible(false)}
          onChanged={() => {
            if (!accessToken) return;
            void conversationApi.getConversation(conversation.id, accessToken).then(async (updated) => {
              await saveConversation(updated);
              setConversation(updated);
            }).catch((error: unknown) => {
              console.error('Le changement du groupe est enregistré, mais sa conversation ne peut pas être actualisée.', error);
              setErrorMessage('Modification enregistrée, mais impossible d’actualiser le groupe.');
            });
          }}
          onLeave={() => router.back()}
        />
      ) : null}
      <BottomSheet
        visible={attachmentMenuVisible}
        title="Ajouter à la discussion"
        onClose={() => setInputMode('none')}
      >
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-around', rowGap: spacing.lg, paddingVertical: spacing.sm }}>
          <AttachmentAction
            icon="document"
            label="Document"
            color="#53697E"
            delay={0}
            onPress={() => {
              setInputMode('none');
              void selectDocument();
            }}
          />
          <AttachmentAction
            icon="camera"
            label="Caméra"
            color={palette.forest}
            delay={45}
            onPress={() => {
              setInputMode('none');
              void selectAttachment('camera');
            }}
          />
          <AttachmentAction
            icon="galleryFilled"
            label="Galerie"
            color="#8C641D"
            delay={90}
            onPress={() => {
              setInputMode('none');
              void selectAttachment('library');
            }}
          />
          <AttachmentAction
            icon="microphone"
            label="Message vocal"
            color="#795A24"
            delay={135}
            onPress={() => {
              setInputMode('none');
              void startVoiceRecording(true);
            }}
          />
        </View>
        <Button
          label="Choisir une vidéo"
          variant="outline"
          onPress={() => {
            setInputMode('none');
            void selectVideoAttachment('library');
          }}
        />
        <Button
          label="Filmer une vidéo"
          variant="outline"
          onPress={() => {
            setInputMode('none');
            void selectVideoAttachment('camera');
          }}
        />
      </BottomSheet>
      <BottomSheet
        visible={microphoneHelpVisible}
        title="Autoriser le micro"
        onClose={() => setMicrophoneHelpVisible(false)}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary, lineHeight: 22 }}>
          {Platform.OS === 'web'
            ? 'Pour enregistrer un message vocal, autorise le microphone dans les paramètres de confidentialité de ton navigateur, puis recharge la page.'
            : 'Pour enregistrer un message vocal, autorise mboa à utiliser le microphone dans les réglages de ton appareil.'}
        </Text>
        {Platform.OS !== 'web' ? (
          <Button
            label="Ouvrir les réglages"
            onPress={() => {
              void Linking.openSettings().then(() => setMicrophoneHelpVisible(false)).catch((error: unknown) => {
                console.warn('Impossible d’ouvrir les réglages du microphone.', error);
                setErrorMessage('Ouvre les réglages de ton appareil pour autoriser le microphone.');
              });
            }}
          />
        ) : null}
        <Button label="Fermer" variant="outline" onPress={() => setMicrophoneHelpVisible(false)} />
      </BottomSheet>
      <BottomSheet
        visible={photoPreviewVisible}
        title={`Aperçu des photos (${selectedPhotos.length}/10)`}
        onClose={() => {
          if (sendingPhotos) return;
          clearPhotoSelection();
        }}
      >
        <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
          {selectedPhotos.length} sélectionnée{selectedPhotos.length > 1 ? 's' : ''} · Appuie sur une vignette pour retirer la photo
        </Text>
        <ScrollView style={{ maxHeight: 310 }} contentContainerStyle={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
          {selectedPhotos.map((photo, index) => {
            const transform = photoTransforms[photo.uri] ?? { rotation: 0, crop: false };
            return (
              <View key={photo.uri} style={{ width: '48%', gap: spacing.xs }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Retirer la photo ${index + 1}`}
                  onPress={() => {
                    releasePhotoPreviewUri(photo.uri);
                    const remaining = selectedPhotos.filter((_, photoIndex) => photoIndex !== index);
                    setSelectedPhotos(remaining);
                    if (!remaining.length) clearPhotoSelection();
                  }}
                  style={{ height: 116, overflow: 'hidden', borderRadius: radii.md, backgroundColor: colors.raised }}
                >
                  <Image
                    source={{ uri: photo.uri }}
                    contentFit="cover"
                    style={{
                      width: '100%',
                      height: '100%',
                      transform: [{ rotate: `${transform.rotation}deg` }],
                    }}
                  />
                  <View style={{ position: 'absolute', top: spacing.xs, left: spacing.xs, width: 26, height: 26, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: colors.primary }}>
                    <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_600SemiBold' }}>{index + 1}</Text>
                  </View>
                  {transform.crop ? (
                    <View style={{ position: 'absolute', right: spacing.xs, bottom: spacing.xs, borderRadius: radii.sm, paddingHorizontal: spacing.xs, backgroundColor: '#00000099' }}>
                      <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>Recadrée</Text>
                    </View>
                  ) : null}
                </Pressable>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Pivoter la photo ${index + 1}`}
                    onPress={() => setPhotoTransforms((current) => ({
                      ...current,
                      [photo.uri]: { ...transform, rotation: (transform.rotation + 90) % 360 },
                    }))}
                    style={{ minHeight: 38, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                      <AppIcon name="rotate" size={14} color={colors.primary} />
                      <Text style={{ color: colors.primary, fontSize: typography.caption }}>Pivoter</Text>
                    </View>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${transform.crop ? 'Annuler le recadrage' : 'Recadrer'} la photo ${index + 1}`}
                    onPress={() => setPhotoTransforms((current) => ({
                      ...current,
                      [photo.uri]: { ...transform, crop: !transform.crop },
                    }))}
                    style={{ minHeight: 38, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                      <AppIcon name={transform.crop ? 'check' : 'crop'} size={14} color={transform.crop ? colors.secondaryText : colors.primary} />
                      <Text style={{ color: transform.crop ? colors.secondaryText : colors.primary, fontSize: typography.caption }}>
                        {transform.crop ? 'Carré' : 'Recadrer'}
                      </Text>
                    </View>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Déplacer la photo ${index + 1} vers le haut`}
                    accessibilityState={{ disabled: index === 0 }}
                    disabled={index === 0}
                    onPress={() => setSelectedPhotos((current) => {
                      if (index === 0) return current;
                      const reordered = [...current];
                      [reordered[index - 1], reordered[index]] = [reordered[index], reordered[index - 1]];
                      return reordered;
                    })}
                    style={{ width: 32, minHeight: 38, justifyContent: 'center', alignItems: 'center' }}
                  >
                    <Text style={{ color: index === 0 ? colors.mutedText : colors.primary, fontSize: 18 }}>↑</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Déplacer la photo ${index + 1} vers le bas`}
                    accessibilityState={{ disabled: index === selectedPhotos.length - 1 }}
                    disabled={index === selectedPhotos.length - 1}
                    onPress={() => setSelectedPhotos((current) => {
                      if (index >= current.length - 1) return current;
                      const reordered = [...current];
                      [reordered[index], reordered[index + 1]] = [reordered[index + 1], reordered[index]];
                      return reordered;
                    })}
                    style={{ width: 32, minHeight: 38, justifyContent: 'center', alignItems: 'center' }}
                  >
                    <Text style={{ color: index === selectedPhotos.length - 1 ? colors.mutedText : colors.primary, fontSize: 18 }}>↓</Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </ScrollView>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Qualité HD</Text>
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>Jusqu’à 2 560 px (sinon 1 600 px)</Text>
          </View>
          <Switch
            accessibilityLabel="Qualité HD"
            value={photoQualityHD}
            onValueChange={setPhotoQualityHD}
            trackColor={{ false: colors.border, true: colors.primarySoft }}
            thumbColor={photoQualityHD ? colors.primary : colors.mutedText}
          />
        </View>
        <TextInput
          accessibilityLabel="Légende des photos"
          value={photoCaption}
          onChangeText={setPhotoCaption}
          maxLength={2000}
          placeholder="Ajouter une légende"
          placeholderTextColor={colors.mutedText}
          style={{ minHeight: 46, paddingHorizontal: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised, color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}
        />
        <Button
          label={`Envoyer à ${conversation?.title ?? 'la discussion'}`}
          onPress={() => void sendSelectedPhotos()}
          loading={sendingPhotos}
          disabled={!selectedPhotos.length || sendingPhotos}
        />
      </BottomSheet>
       <BottomSheet
         visible={videoPreviewVisible}
         title="Aperçu de la vidéo"
         onClose={() => {
           if (!sendingVideo) clearVideoSelection();
         }}
       >
         {videoDraft ? (
           <>
             <View style={{ height: 220, overflow: 'hidden', borderRadius: radii.md, backgroundColor: colors.raised }}>
               <Image
                 source={{ uri: videoDraft.thumbnailUri }}
                 contentFit="contain"
                 accessibilityLabel="Aperçu de la vidéo sélectionnée"
                 style={{ width: '100%', height: '100%' }}
               />
             </View>
             <Text numberOfLines={1} style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
               {videoDraft.fileName}
             </Text>
             <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
               {formatAudioTime(videoDraft.durationSeconds)} · {formatMediaSize(videoDraft.size)} · MP4/MOV/WebM
             </Text>
             <TextInput
               accessibilityLabel="Légende de la vidéo"
               value={videoCaption}
               onChangeText={setVideoCaption}
               maxLength={2000}
               placeholder="Ajouter une légende"
               placeholderTextColor={colors.mutedText}
               style={{ minHeight: 46, paddingHorizontal: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised, color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}
             />
             <Button
               label={`Envoyer à ${conversation?.title ?? 'la discussion'}`}
               onPress={() => void sendVideoDraft()}
               loading={sendingVideo}
               disabled={!videoDraft || sendingVideo}
             />
           </>
         ) : null}
       </BottomSheet>
       <BottomSheet
         visible={documentPreviewVisible}
         title="Aperçu du document"
         onClose={() => {
           if (!sendingDocument) clearDocumentSelection();
         }}
       >
         {documentDraft ? (
           <>
             <View style={{ minHeight: 84, flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised }}>
               <View style={{ width: 50, height: 56, alignItems: 'center', justifyContent: 'center', borderRadius: radii.sm, backgroundColor: colors.primarySoft }}>
                 <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold', fontSize: 15 }}>
                   {documentDraft.fileName.split('.').pop()?.toUpperCase()}
                 </Text>
               </View>
               <View style={{ flex: 1, gap: spacing.xs }}>
                 <Text numberOfLines={2} style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                   {documentDraft.fileName}
                 </Text>
                 <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                   {formatMediaSize(documentDraft.size)} · {documentDraft.mimeType}
                 </Text>
               </View>
             </View>
             <TextInput
               accessibilityLabel="Légende du document"
               value={documentCaption}
               onChangeText={setDocumentCaption}
               maxLength={2000}
               placeholder="Ajouter une légende"
               placeholderTextColor={colors.mutedText}
               style={{ minHeight: 46, paddingHorizontal: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised, color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}
             />
             <Button
               label={`Envoyer à ${conversation?.title ?? 'la discussion'}`}
               onPress={() => void sendDocumentDraft()}
               loading={sendingDocument}
               disabled={!documentDraft || sendingDocument}
             />
           </>
         ) : null}
       </BottomSheet>
      <BottomSheet
        visible={conversationOptionsStep !== 'closed'}
        title={conversationOptionsStep === 'menu'
          ? i18n.t('chats:conversationOptions.title')
          : conversationOptionsStep === 'clear'
            ? i18n.t('chats:conversationOptions.clearTitle')
            : conversationOptionsStep === 'block'
              ? i18n.t(optionsBlockTarget
                ? 'chats:conversationOptions.blockTitle'
                : 'chats:conversationOptions.unblockTitle', { contact: conversation?.title })
              : conversationOptionsStep === 'delete'
                ? i18n.t('chats:conversationOptions.deleteTitle')
                : conversation?.title ?? i18n.t('chats:conversationOptions.contactFallback')}
        onClose={closeConversationOptions}
        headerLeft={(
          <AppIconButton
            name="back"
            label={i18n.t('common:actions.back')}
            onPress={closeConversationOptions}
            color={colors.text}
            containerStyle={{ width: 48, height: 48, minWidth: 48, minHeight: 48 }}
          />
        )}
        closeLabel={i18n.t('chats:conversationOptions.close')}
        safeAreaTop
        scrollable
      >
        {conversationOptionsStep === 'menu' ? (
          <>
            <Button
              label={i18n.t('chats:conversationOptions.contact')}
              variant="outline"
              onPress={() => moveConversationOptions('menu', 'contact')}
            />
            {conversation?.peerUserId ? (
              <Button
                label={i18n.t(peerBlocked
                  ? 'chats:conversationOptions.unblock'
                  : 'chats:conversationOptions.block')}
                variant={peerBlocked ? 'outline' : 'danger'}
                onPress={() => beginOptionsBlockChange('menu')}
              />
            ) : null}
            <Button
              label={i18n.t('chats:conversationOptions.clear')}
              variant="danger"
              onPress={beginClearConfirmation}
            />
            <Button
              label={i18n.t('chats:conversationOptions.delete')}
              variant="danger"
              onPress={() => moveConversationOptions('menu', 'delete')}
            />
            <Button
              label={i18n.t('chats:conversationOptions.cancel')}
              variant="outline"
              onPress={closeConversationOptions}
            />
          </>
        ) : conversationOptionsStep === 'clear' ? (
          <>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {i18n.t('chats:conversationOptions.clearMessage')}
            </Text>
            <Button
              label={i18n.t('chats:conversationOptions.clearConfirm')}
              variant="danger"
              onPress={confirmClearFromOptions}
            />
            <Button
              label={i18n.t('chats:conversationOptions.cancel')}
              variant="outline"
              onPress={closeConversationOptions}
            />
          </>
        ) : conversationOptionsStep === 'block' ? (
          <>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {i18n.t(optionsBlockTarget
                ? 'chats:conversationOptions.blockMessage'
                : 'chats:conversationOptions.unblockMessage')}
            </Text>
            <Button
              label={i18n.t(optionsBlockTarget
                ? 'chats:conversationOptions.blockConfirm'
                : 'chats:conversationOptions.unblockConfirm')}
              variant={optionsBlockTarget ? 'danger' : 'primary'}
              onPress={confirmBlockFromOptions}
            />
            <Button
              label={i18n.t('chats:conversationOptions.cancel')}
              variant="outline"
              onPress={closeConversationOptions}
            />
          </>
        ) : conversationOptionsStep === 'delete' ? (
          <>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {i18n.t('chats:conversationOptions.deleteMessage')}
            </Text>
            <Button
              label={i18n.t('chats:conversationOptions.deleteConfirm')}
              variant="danger"
              onPress={confirmDeleteFromOptions}
            />
            <Button
              label={i18n.t('chats:conversationOptions.cancel')}
              variant="outline"
              onPress={closeConversationOptions}
            />
          </>
        ) : conversationOptionsStep === 'contact' ? (
          renderContactCard(
            () => beginOptionsBlockChange('contact'),
            closeConversationOptions,
            () => openReportSheet(false),
            () => openReportSheet(true),
          )
        ) : null}
      </BottomSheet>
      <BottomSheet
        visible={contactVisible}
        title={conversation?.title ?? i18n.t('chats:conversationOptions.contactFallback')}
        onClose={() => setContactVisible(false)}
      >
        {renderContactCard(
          () => requestPeerBlockChange(!peerBlocked),
          () => setContactVisible(false),
          () => openReportSheet(false),
          () => openReportSheet(true),
        )}
      </BottomSheet>
      <BottomSheet
        visible={reportVisible}
        title={i18n.t('chats:conversationOptions.reportTitle')}
        onClose={() => setReportVisible(false)}
        scrollable
      >
        {reportSuccess ? (
          <>
            <Text accessibilityRole="alert" style={{ color: reportSuccess === 'block_error' ? colors.danger : colors.text, fontSize: typography.body }}>
              {i18n.t(reportSuccess === 'queued'
                ? 'chats:conversationOptions.reportQueued'
                : reportSuccess === 'block_error'
                  ? 'chats:conversationOptions.reportBlockError'
                  : 'chats:conversationOptions.reportSent')}
            </Text>
            {reportSuccess === 'block_error' ? (
              <Button
                label={i18n.t('chats:conversationOptions.reportRetry')}
                loading={reportSubmitting}
                onPress={() => void submitReport()}
              />
            ) : null}
            <Button
              label={i18n.t('chats:conversationOptions.reportClose')}
              variant="outline"
              onPress={() => setReportVisible(false)}
            />
          </>
        ) : (
          <>
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}>
              {i18n.t('chats:conversationOptions.reportReason')}
            </Text>
            {reportReasons.map((reason) => (
              <Pressable
                key={reason}
                accessibilityRole="radio"
                accessibilityLabel={i18n.t(`chats:conversationOptions.reportReasons.${reason}`)}
                accessibilityState={{ checked: reportReason === reason }}
                onPress={() => {
                  setReportReason(reason);
                  setReportSuccess(null);
                  setReportPendingSubmission(null);
                  setReportError('');
                }}
                style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
              >
                <View style={{
                  width: 22,
                  height: 22,
                  borderRadius: radii.pill,
                  borderWidth: 1,
                  borderColor: reportReason === reason ? colors.primary : colors.border,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}>
                  {reportReason === reason ? <View style={{ width: 10, height: 10, borderRadius: radii.pill, backgroundColor: colors.primary }} /> : null}
                </View>
                <Text style={{ flex: 1, color: colors.text }}>
                  {i18n.t(`chats:conversationOptions.reportReasons.${reason}`)}
                </Text>
              </Pressable>
            ))}
            <TextInput
              accessibilityLabel={i18n.t('chats:conversationOptions.reportComment')}
              value={reportComment}
              onChangeText={(value) => {
                setReportComment(value);
                setReportPendingSubmission(null);
                setReportError('');
              }}
              placeholder={i18n.t('chats:conversationOptions.reportComment')}
              placeholderTextColor={colors.mutedText}
              maxLength={500}
              multiline
              style={{ minHeight: 90, padding: spacing.md, borderRadius: radii.md, borderWidth: 1, borderColor: colors.border, color: colors.text, textAlignVertical: 'top' }}
            />
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel={i18n.t('chats:conversationOptions.reportAttachMessages')}
              accessibilityHint={i18n.t('chats:conversationOptions.reportAttachDetails')}
              accessibilityState={{ checked: reportAttachMessages }}
              onPress={() => {
                setReportAttachMessages((value) => !value);
                setReportPendingSubmission(null);
                setReportError('');
              }}
              style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
            >
              <View style={{
                width: 22,
                height: 22,
                borderRadius: radii.sm,
                borderWidth: 1,
                borderColor: reportAttachMessages ? colors.primary : colors.border,
                backgroundColor: reportAttachMessages ? colors.primary : 'transparent',
                alignItems: 'center',
                justifyContent: 'center',
              }}>
                {reportAttachMessages ? <Text style={{ color: colors.onPrimary }}>✓</Text> : null}
              </View>
              <Text style={{ flex: 1, color: colors.text }}>
                {i18n.t('chats:conversationOptions.reportAttachMessages')}
              </Text>
            </Pressable>
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
              {i18n.t('chats:conversationOptions.reportAttachDetails')}
            </Text>
            {reportError ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{reportError}</Text> : null}
            <Button
              label={i18n.t(reportError ? 'chats:conversationOptions.reportRetry' : 'chats:conversationOptions.reportSend')}
              loading={reportSubmitting}
              disabled={!reportReason}
              variant="danger"
              onPress={() => void submitReport()}
            />
          </>
        )}
      </BottomSheet>
      <BottomSheet
        visible={mediaInfoVisible}
        title={`Médias · ${conversation?.title ?? 'Discussion'}`}
        onClose={() => setMediaInfoVisible(false)}
      >
        <View style={{ flexDirection: 'row', gap: spacing.xs }}>
          {([
            ['media', 'Médias'],
            ['documents', 'Documents'],
            ['links', 'Liens'],
          ] as const).map(([tab, label]) => (
            <Pressable
              key={tab}
              accessibilityRole="tab"
              accessibilityState={{ selected: mediaInfoTab === tab }}
              onPress={() => setMediaInfoTab(tab)}
              style={{
                flex: 1,
                alignItems: 'center',
                paddingVertical: spacing.sm,
                borderRadius: radii.md,
                backgroundColor: mediaInfoTab === tab ? colors.primarySoft : colors.raised,
              }}
            >
              <Text style={{ color: mediaInfoTab === tab ? colors.primary : colors.mutedText, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
        <ScrollView style={{ maxHeight: 390 }} contentContainerStyle={{ gap: spacing.sm, paddingBottom: spacing.sm }}>
          {mediaInfoTab === 'media' ? (
            viewerMedia.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs }}>
                {viewerMedia.map((item, index) => (
                  <MediaGridTile
                    key={`${item.messageId}:${item.key}`}
                    item={item}
                    onPress={() => {
                      setMediaInfoVisible(false);
                      setViewerIndex(index);
                    }}
                  />
                ))}
              </View>
            ) : <Text style={{ color: colors.mutedText, textAlign: 'center', paddingVertical: spacing.xl }}>Aucun média dans cette discussion.</Text>
          ) : mediaInfoTab === 'documents' ? (
            documentEntries.length ? documentEntries.map((document) => (
              <Pressable
                key={document.key}
                accessibilityRole="button"
                accessibilityLabel={`Ouvrir ${document.fileName}, ${formatMediaSize(document.size)}`}
                onPress={() => void openDocumentInMediaTab(document)}
                style={{ minHeight: 62, flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.sm, borderRadius: radii.md, backgroundColor: colors.raised }}
              >
                <View style={{ width: 42, height: 46, alignItems: 'center', justifyContent: 'center', borderRadius: radii.sm, backgroundColor: colors.primarySoft }}>
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold', fontSize: 11 }}>{document.fileName.split('.').pop()?.toUpperCase() ?? 'FILE'}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>{document.fileName}</Text>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{formatMediaSize(document.size)} · {document.mimeType}</Text>
                </View>
                <Text style={{ color: colors.primary, fontSize: typography.caption }}>Ouvrir</Text>
              </Pressable>
            )) : <Text style={{ color: colors.mutedText, textAlign: 'center', paddingVertical: spacing.xl }}>Aucun document dans cette discussion.</Text>
          ) : conversationLinks.length ? conversationLinks.map((link, index) => (
            <Pressable
              key={`${link.messageId}:${index}`}
              accessibilityRole="link"
              accessibilityLabel={`Ouvrir le lien ${link.url}`}
              onPress={() => {
                void Linking.openURL(link.url).catch((error: unknown) => {
                  console.warn('Impossible d’ouvrir le lien enregistré.', error);
                  setErrorMessage('Impossible d’ouvrir ce lien.');
                });
              }}
              style={{ padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.raised }}
            >
              <Text numberOfLines={2} style={{ color: colors.primary, textDecorationLine: 'underline', fontSize: typography.secondary }}>{link.url}</Text>
              <Text numberOfLines={1} style={{ marginTop: spacing.xs, color: colors.mutedText, fontSize: typography.caption }}>{link.message.text}</Text>
            </Pressable>
          )) : <Text style={{ color: colors.mutedText, textAlign: 'center', paddingVertical: spacing.xl }}>Aucun lien dans cette discussion.</Text>}
        </ScrollView>
      </BottomSheet>
      <MediaViewer
        visible={viewerIndex !== null}
        item={viewerIndex === null ? undefined : viewerMedia[viewerIndex]}
        index={viewerIndex ?? 0}
        total={viewerMedia.length}
        online={isOnline ?? false}
        accessToken={accessToken}
        onClose={() => setViewerIndex(null)}
        onNavigate={(direction) => setViewerIndex((current) =>
          current === null ? null : Math.max(0, Math.min(viewerMedia.length - 1, current + direction)),
        )}
        onReply={(message) => {
          setViewerIndex(null);
          setReplyingTo(message);
        }}
        onDelete={(message) => {
          setViewerIndex(null);
          void removeMessage(message);
        }}
        onSave={beginGallerySave}
        saving={gallerySaveState?.status === 'saving'}
        canDelete={Boolean(user && viewerIndex !== null && viewerMedia[viewerIndex]?.message.senderId === user.id)}
      />
      <GallerySaveModal
        state={gallerySaveState}
        onRetry={retryGallerySave}
        onClose={closeGallerySave}
        onOpenSettings={openGallerySettings}
      />
    </ChatScreenLayout>
  );
}
