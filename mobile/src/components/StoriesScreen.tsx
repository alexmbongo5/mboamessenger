import { File as ExpoFile } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Crypto from 'expo-crypto';
import * as Network from 'expo-network';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Image,
  Keyboard,
  Modal,
  PanResponder,
  Platform,
  PixelRatio,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useKeyboardState } from 'react-native-keyboard-controller';
import Animated, { FadeInDown } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import {
  ApiClientError,
  beginClientAction,
  conversationApi,
  finishClientAction,
  getApiErrorMessage,
  logClientAction,
  storyApi,
  postsApi,
  type ClientActionDiagnostic,
  type Story,
  type StoryFeed,
  type StoryGroup,
  type Post,
} from '../api/client';
import { mergePendingMyStories, upsertMyStory } from '../api/storySyncSchemas';
import { Avatar } from './Avatar';
import { BottomSheet } from './BottomSheet';
import { Username } from './Username';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Header } from './Header';
import { AppIcon } from './AppIcon';
import { AppIconButton } from './AppIconButton';
import { ChatInputBar } from './ChatInputBar';
import { ChatKeyboardStickyView } from './ChatScreenLayout';
import { Input } from './Input';
import { Skeleton } from './Skeleton';
import { Toast } from './Toast';
import { useAuthStore } from '../store/auth';
import { useSyncStore } from '../store/sync';
import i18n from '../i18n';
import { formatRelativeDate } from '../lib/dateTime';
import { useDateTimeRefresh } from '../lib/useDateTimeRefresh';
import {
  cacheStoryMedia,
  cacheMedia,
  cacheLocalMedia,
  getCachedMedia,
  getPendingImagePlaybackUri,
  getPendingVideoPlaybackUri,
  getStoryPublishOutbox,
  getLastStorySyncAt,
  getLocalPreference,
  getLocalStoryFeed,
  queueStoryDeletion,
  queueStoryView,
  persistPendingImage,
  persistPendingVideo,
  removePendingImage,
  removePendingVideo,
  removeStoryPublishOutbox,
  saveStoryPublishOutbox,
  removeCachedMedia,
  refreshLocalConversationSummary,
  releaseCachedMediaUri,
  saveConversation,
  saveMessages,
  saveStorySnapshot,
  subscribeLocalChanges,
  trimStoryMediaCache,
  type StoryPublishOutboxItem,
} from '../data/localDatabase';
import { cancelQueuedUpload, refreshStoriesNow, wakeSync } from '../data/syncService';
import { useTheme } from '../theme/ThemeProvider';
import { palette, radii, spacing, typography } from '../theme/tokens';
import { prepareMediaForUpload } from '../lib/posts/mediaPipeline';
import { SharedVideo } from './SharedVideo';

const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const STORY_COLORS = [palette.forest, palette.forestDark, palette.ochre, palette.gold, '#385C89', '#7A426D', '#7A4F32'];
const QUICK_REACTIONS = ['❤️', '😂', '👍', '🙏', '😮', '😢'];

type SelectedMedia = {
  uri: string;
  type: 'photo' | 'video';
  contentType: string;
  size: number;
  width: number;
  height: number;
  durationSeconds: number;
  name: string;
  file?: Blob;
};

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

function timeLabel(value: string): string {
  return formatRelativeDate(value, i18n.resolvedLanguage ?? i18n.language);
}

function storyLastUpdatedLabel(value: string | null): string {
  if (!value) return 'Aucune mise à jour sur cet appareil';
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return 'Dernière mise à jour à l’instant';
  if (minutes < 60) return `Dernière mise à jour il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `Dernière mise à jour il y a ${hours} h`;
}

function arcPath(radius: number, center: number, start: number, end: number): string {
  const point = (angle: number) => ({
    x: center + radius * Math.cos(angle - Math.PI / 2),
    y: center + radius * Math.sin(angle - Math.PI / 2),
  });
  const first = point(start);
  const last = point(end);
  const largeArc = end - start > Math.PI ? 1 : 0;
  return `M ${first.x} ${first.y} A ${radius} ${radius} 0 ${largeArc} 1 ${last.x} ${last.y}`;
}

function StoryRing({ count, seen, children }: { count: number; seen: boolean; children: React.ReactNode }) {
  const size = 62;
  const center = size / 2;
  const radius = 28;
  const segments = Math.max(1, count);
  const gap = Math.min(0.13, 0.055 * segments);
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={{ position: 'absolute' }}>
        {Array.from({ length: segments }, (_, index) => {
          const segment = (Math.PI * 2) / segments;
          const start = index * segment + gap / 2;
          const end = (index + 1) * segment - gap / 2;
          return (
            <Path
              key={index}
              d={arcPath(radius, center, start, end)}
              fill="none"
              stroke={seen ? '#A6AEA8' : palette.forest}
              strokeWidth={3}
              strokeLinecap="round"
            />
          );
        })}
        {!seen ? (
          <Path d={arcPath(radius, center, 0.15, 0.42)} fill="none" stroke={palette.gold} strokeWidth={3} strokeLinecap="round" />
        ) : null}
      </Svg>
      {children}
    </View>
  );
}

function CameraCapture({
  mode,
  onClose,
  onCaptured,
}: {
  mode: 'photo' | 'video';
  onClose: () => void;
  onCaptured: (media: SelectedMedia) => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const cameraRef = useRef<CameraView>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [cameraReady, setCameraReady] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState('');
  const recordingStartedAt = useRef<number | null>(null);

  useEffect(() => {
    if (!permission?.granted) void requestPermission();
  }, [permission?.granted, requestPermission]);

  const capture = async () => {
    setError('');
    try {
      if (mode === 'photo') {
        const picture = await cameraRef.current?.takePictureAsync({ quality: 1 });
        if (!picture?.uri) throw new Error('Camera returned no image URI.');
        const file = new ExpoFile(picture.uri);
        onCaptured({
          uri: picture.uri,
          type: 'photo',
          contentType: 'image/jpeg',
          size: file.size ?? 0,
          width: picture.width,
          height: picture.height,
          durationSeconds: 0,
          name: 'story.jpg',
        });
        return;
      }
      if (recording) {
        cameraRef.current?.stopRecording();
        setRecording(false);
        return;
      }
      setRecording(true);
      recordingStartedAt.current = Date.now();
      const video = await cameraRef.current?.recordAsync({ maxDuration: 30, codec: 'avc1' });
      setRecording(false);
      if (!video?.uri) return;
      const file = new ExpoFile(video.uri);
      const durationSeconds = Math.max(1, Math.min(30, Math.ceil((Date.now() - (recordingStartedAt.current ?? Date.now())) / 1000)));
      recordingStartedAt.current = null;
      onCaptured({
        uri: video.uri,
        type: 'video',
        contentType: Platform.OS === 'ios' ? 'video/quicktime' : 'video/mp4',
        size: file.size ?? 0,
        width: 0,
        height: 0,
        durationSeconds,
        name: Platform.OS === 'ios' ? 'story.mov' : 'story.mp4',
      });
    } catch (captureError) {
      setRecording(false);
      setError(getApiErrorMessage(captureError, 'Impossible d’utiliser la caméra.'));
    }
  };

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#09130D', paddingTop: insets.top, paddingBottom: insets.bottom }}>
        {permission?.granted ? (
          <CameraView
            ref={cameraRef}
            style={{ flex: 1 }}
            mode={mode === 'video' ? 'video' : 'picture'}
            facing="back"
            videoQuality="480p"
            videoBitrate={1_500_000}
            onCameraReady={() => setCameraReady(true)}
            onMountError={(mountError) => setError(mountError.message)}
          />
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl }}>
            <Text style={{ color: '#FFFFFF', fontSize: typography.body, textAlign: 'center' }}>
              Autorise l’accès à la caméra pour créer une story.
            </Text>
            <Button label="Autoriser la caméra" onPress={() => void requestPermission()} />
          </View>
        )}
        <View style={{ position: 'absolute', left: 0, right: 0, top: insets.top + spacing.md, flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: spacing.lg }}>
          <AppIconButton name="close" label="Fermer la caméra" onPress={onClose} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_600SemiBold', fontSize: typography.body, paddingTop: spacing.md }}>
            {mode === 'photo' ? 'Photo' : 'Vidéo · 30 s max'}
          </Text>
          <View style={{ width: 44 }} />
        </View>
        {error ? <Text accessibilityRole="alert" style={{ color: '#FFD5D2', textAlign: 'center', padding: spacing.md }}>{error}</Text> : null}
        <View style={{ alignItems: 'center', padding: spacing.xl }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={recording ? 'Arrêter la vidéo' : mode === 'photo' ? 'Prendre une photo' : 'Enregistrer une vidéo'}
            disabled={!cameraReady || !permission?.granted}
            onPress={() => void capture()}
            style={{
              width: 72,
              height: 72,
              borderRadius: radii.pill,
              borderWidth: 5,
              borderColor: '#FFFFFF',
              backgroundColor: recording ? colors.danger : colors.primary,
              opacity: cameraReady ? 1 : 0.5,
            }}
          />
        </View>
      </View>
    </Modal>
  );
}

async function createVideoStoryThumbnail(uri: string): Promise<{ uri: string; width: number; height: number }> {
  if (Platform.OS !== 'web') {
    return VideoThumbnails.getThumbnailAsync(uri, { time: 0, quality: 0.55 });
  }

  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error('Impossible de créer la miniature vidéo.'));
      video.src = uri;
      video.load();
    });
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Impossible de créer la miniature vidéo.');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result
        ? resolve(result)
        : reject(new Error('Impossible d’encoder la miniature vidéo.')), 'image/jpeg', 0.55);
    });
    return { uri: URL.createObjectURL(blob), width: canvas.width, height: canvas.height };
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

async function cacheStoryThumbnail(
  storyId: string,
  uri: string,
  type: 'photo' | 'video',
): Promise<void> {
  const key = `story-thumb:${storyId}`;
  const existing = await getCachedMedia(key);
  if (existing) {
    if (existing.uri.startsWith('blob:')) releaseCachedMediaUri(existing.uri);
    return;
  }
  const thumbnail = type === 'photo'
    ? await manipulateAsync(uri, [{ resize: { width: 240 } }], {
        compress: 0.55,
        format: SaveFormat.JPEG,
      })
    : await createVideoStoryThumbnail(uri);
  try {
    await cacheLocalMedia(key, thumbnail.uri);
  } finally {
    if (Platform.OS === 'web' && thumbnail.uri.startsWith('blob:')) URL.revokeObjectURL(thumbnail.uri);
  }
  const configuredLimit = await getLocalPreference('storyCacheLimitBytes');
  const limit = typeof configuredLimit === 'number' && Number.isSafeInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : 200 * 1024 * 1024;
  await trimStoryMediaCache(limit);
}

function StoryUnavailable({
  thumbnailUri,
  onRetry,
  retrying = false,
}: {
  thumbnailUri?: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, backgroundColor: '#0B1B12' }}>
      {thumbnailUri ? (
        <Image
          accessible={false}
          blurRadius={24}
          source={{ uri: thumbnailUri }}
          resizeMode="cover"
          style={[StyleSheet.absoluteFill, { opacity: 0.35 }]}
        />
      ) : null}
      <View
        accessible
        accessibilityLabel="Média disponible avec une connexion"
        style={{ alignItems: 'center', justifyContent: 'center', gap: spacing.sm }}
      >
        <AppIcon name="download" size={30} color="#AAB8AF" />
        <Text style={{ color: '#D5DED7', fontSize: typography.secondary }}>Disponible avec une connexion</Text>
      </View>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Réessayer"
          disabled={retrying}
          onPress={onRetry}
          style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md }}
        >
          {retrying ? <ActivityIndicator color="#FFFFFF" /> : <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>}
        </Pressable>
      ) : null}
    </View>
  );
}

async function getFreshStoryMediaUrl(storyId: string): Promise<string> {
  const accessToken = useAuthStore.getState().accessToken;
  if (!accessToken) throw new Error('Reconnecte-toi pour réessayer la lecture.');
  const snapshot = await storyApi.sync(accessToken, 0);
  const stories = [
    ...snapshot.myStories,
    ...snapshot.recent.flatMap((group) => group.stories),
    ...snapshot.viewed.flatMap((group) => group.stories),
  ];
  const story = stories.find((item) => item.id === storyId);
  if (!story?.mediaUrl) throw new Error('Cette story n’est plus disponible.');
  return story.mediaUrl;
}

function StoryMediaUnavailable({
  story,
  viewer,
  paused,
  muted,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onUnavailable,
}: {
  story: Story;
  viewer: boolean;
  paused: boolean;
  muted: boolean;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onUnavailable?: () => void;
}) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState(false);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!mediaUrl) onUnavailable?.();
  }, [mediaUrl, onUnavailable]);

  const retry = async () => {
    setRetrying(true);
    setError(false);
    try {
      setMediaUrl(await getFreshStoryMediaUrl(story.id));
    } catch (reason) {
      setError(true);
      console.warn('Impossible de récupérer le lien média de la story.', reason);
    } finally {
      setRetrying(false);
    }
  };

  if (mediaUrl) {
    return (
      <StoryContent
        story={{ ...story, mediaUrl }}
        viewer={viewer}
        paused={paused}
        muted={muted}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onUnavailable={onUnavailable}
      />
    );
  }
  return (
    <View
      accessibilityRole="alert"
      style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, backgroundColor: '#08120C', padding: spacing.lg }}
    >
      <Text style={{ color: '#FFFFFF', textAlign: 'center' }}>
        {error ? 'Cette story n’est pas disponible pour le moment.' : 'Le média de cette story est indisponible.'}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Réessayer"
        disabled={retrying}
        onPress={() => void retry()}
        style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.md }}
      >
        {retrying
          ? <ActivityIndicator color="#FFFFFF" />
          : <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>}
      </Pressable>
    </View>
  );
}

type StoryVideoPlayerProps = {
  uri: string;
  thumbnailUri?: string;
  viewer?: boolean;
  paused?: boolean;
  muted?: boolean;
  durationFallbackSeconds?: number;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onRetry?: () => void;
  retrying?: boolean;
};

function StoryVideoPlayer({
  uri,
  thumbnailUri,
  viewer = false,
  paused = false,
  muted = false,
  durationFallbackSeconds,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onRetry,
}: StoryVideoPlayerProps) {
  return (
    <SharedVideo
      uri={uri}
      posterUri={thumbnailUri}
      active={viewer}
      autoPlay={viewer && !paused}
      paused={paused}
      muted={muted}
      playbackBehavior={viewer ? 'story' : 'standard'}
      durationFallbackSeconds={durationFallbackSeconds}
      contentFit="contain"
      style={{ flex: 1 }}
      onDurationChange={onDurationChange}
      onProgressChange={viewer ? onProgressChange : undefined}
      onPlaybackStateChange={onPlaybackStateChange}
      onPlaybackEnd={onPlaybackEnd}
      onPlaybackError={onPlaybackError}
      onRetry={onRetry}
    />
  );
}

function StoryVideo({
  id,
  uri,
  thumbnailUrl,
  cache = true,
  viewer = false,
  paused = false,
  muted = false,
  durationFallbackSeconds,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onUnavailable,
}: {
  id: string;
  uri: string;
  thumbnailUrl?: string | null;
  cache?: boolean;
  viewer?: boolean;
  paused?: boolean;
  muted?: boolean;
  durationFallbackSeconds?: number;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onUnavailable?: () => void;
}) {
  const [cachedUri, setCachedUri] = useState<string>();
  const [playerUri, setPlayerUri] = useState<string>();
  const [thumbnailUri, setThumbnailUri] = useState<string>();
  const [cacheChecked, setCacheChecked] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [playerAttempt, setPlayerAttempt] = useState(0);
  const isOnline = useSyncStore((state) => state.isOnline);
  const retryPlayback = async () => {
    if (!cache) {
      setPlayerAttempt((current) => current + 1);
      return;
    }
    setRetrying(true);
    try {
      const freshUrl = await getFreshStoryMediaUrl(id);
      await removeCachedMedia([`story:${id}`, id]);
      setCachedUri(undefined);
      setPlayerUri(freshUrl);
    } catch (error) {
      console.warn('Impossible de réessayer la lecture de la vidéo.', error);
    } finally {
      setRetrying(false);
    }
  };
  useEffect(() => {
    setCachedUri(undefined);
    setPlayerUri(undefined);
    setThumbnailUri(thumbnailUrl ?? undefined);
    setCacheChecked(false);
  }, [id, thumbnailUrl, uri]);
  useEffect(() => {
    if (!cache) {
      setCacheChecked(true);
      return;
    }
    let active = true;
    let cachedObjectUri: string | undefined;
    let thumbnailObjectUri: string | undefined;
    const setThumbnail = (uri: string) => {
      if (thumbnailObjectUri && thumbnailObjectUri !== uri) releaseCachedMediaUri(thumbnailObjectUri);
      thumbnailObjectUri = uri.startsWith('blob:') ? uri : undefined;
      setThumbnailUri(uri);
    };
    const loadThumbnail = async () => {
      if (thumbnailUrl) await cacheMedia(`story-thumb:${id}`, thumbnailUrl, `${id}-thumb.jpg`);
      else await cacheStoryThumbnail(id, uri, 'video');
      const thumbnail = await getCachedMedia(`story-thumb:${id}`);
      if (!thumbnail) return;
      if (active) {
        setThumbnail(thumbnail.uri);
      } else if (thumbnail.uri.startsWith('blob:')) {
        releaseCachedMediaUri(thumbnail.uri);
      }
    };
    void getCachedMedia(`story-thumb:${id}`).then((thumbnail) => {
      if (!thumbnail) return;
      if (active) {
        setThumbnail(thumbnail.uri);
      } else if (thumbnail.uri.startsWith('blob:')) {
        releaseCachedMediaUri(thumbnail.uri);
      }
    }).catch((error: unknown) => console.warn('Impossible de lire la miniature de la story.', error));
    void getCachedMedia(`story:${id}`).then(async (cached) => {
      if (cached) {
        if (active) {
          cachedObjectUri = cached.uri.startsWith('blob:') ? cached.uri : undefined;
          setCachedUri(cached.uri);
          await loadThumbnail().catch((error: unknown) => {
            console.warn('Impossible de mettre la miniature vidéo en cache.', error);
          });
          if (active) setCacheChecked(true);
        } else if (cached.uri.startsWith('blob:')) {
          releaseCachedMediaUri(cached.uri);
        }
        return;
      }
      const legacyCached = await getCachedMedia(id);
      if (legacyCached) {
        if (active) {
          cachedObjectUri = legacyCached.uri.startsWith('blob:') ? legacyCached.uri : undefined;
          setCachedUri(legacyCached.uri);
          await loadThumbnail().catch((error: unknown) => {
            console.warn('Impossible de mettre la miniature vidéo en cache.', error);
          });
          if (active) setCacheChecked(true);
        } else if (legacyCached.uri.startsWith('blob:')) {
          releaseCachedMediaUri(legacyCached.uri);
        }
        return;
      }
      if (active && isOnline !== false) {
        await loadThumbnail().catch((error: unknown) => {
          console.warn('Impossible de mettre la miniature vidéo en cache.', error);
        });
        if (active) setCacheChecked(true);
      } else if (active) setCacheChecked(true);
    }).catch((error: unknown) => {
      console.warn('Impossible de lire le cache vidéo.', error);
      if (active) setCacheChecked(true);
    });
    return () => {
      active = false;
      if (cachedObjectUri) releaseCachedMediaUri(cachedObjectUri);
      if (thumbnailObjectUri) releaseCachedMediaUri(thumbnailObjectUri);
    };
  }, [cache, id, isOnline, thumbnailUrl, uri]);
  useEffect(() => {
    if (playerUri || !cacheChecked) return;
    const source = cachedUri ?? (isOnline === false ? undefined : uri);
    if (source) setPlayerUri(source);
  }, [cacheChecked, cachedUri, isOnline, playerUri, uri]);
  useEffect(() => {
    if (cache && cacheChecked && isOnline === false && !cachedUri) onUnavailable?.();
  }, [cache, cacheChecked, cachedUri, isOnline, onUnavailable]);

  if (!cache) {
    return (
      <StoryVideoPlayer
        key={`${uri}:${playerAttempt}`}
        uri={uri}
        thumbnailUri={thumbnailUrl ?? undefined}
        paused={paused}
        muted={muted}
        durationFallbackSeconds={durationFallbackSeconds}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onRetry={() => void retryPlayback()}
        retrying={retrying}
      />
    );
  }
  if (!playerUri) {
    if (isOnline === false && cacheChecked && !cachedUri) {
      return <StoryUnavailable thumbnailUri={thumbnailUri} onRetry={() => void retryPlayback()} retrying={retrying} />;
    }
    return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#FFFFFF" /></View>;
  }
  return (
    <View style={{ flex: 1, backgroundColor: '#08120C' }}>
      {viewer && thumbnailUri ? (
        <Image
          accessible={false}
          source={{ uri: thumbnailUri }}
          resizeMode="cover"
          blurRadius={24}
          style={[StyleSheet.absoluteFill, { opacity: 0.5 }]}
        />
      ) : null}
      <StoryVideoPlayer
        key={playerUri}
        uri={playerUri}
        thumbnailUri={thumbnailUri ?? thumbnailUrl ?? undefined}
        viewer={viewer}
        paused={paused}
        muted={muted}
        durationFallbackSeconds={durationFallbackSeconds}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onRetry={() => void retryPlayback()}
        retrying={retrying}
      />
    </View>
  );
}

function LocalStoryMedia({
  story,
  viewer,
  paused,
  muted,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onUnavailable,
}: {
  story: Story;
  viewer: boolean;
  paused: boolean;
  muted: boolean;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onUnavailable?: () => void;
}) {
  const [mediaUri, setMediaUri] = useState<string>();
  const [thumbnailUri, setThumbnailUri] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let mediaObjectUrl: string | undefined;
    let thumbnailObjectUrl: string | undefined;
    setMediaUri(undefined);
    setThumbnailUri(undefined);
    setFailed(false);
    const resolveMedia = story.type === 'video'
      ? getPendingVideoPlaybackUri(story.localMediaUri ?? '')
      : getPendingImagePlaybackUri(story.localMediaUri ?? '');
    void resolveMedia.then((uri) => {
      if (uri.startsWith('blob:')) mediaObjectUrl = uri;
      if (active) setMediaUri(uri);
      else if (mediaObjectUrl) releaseCachedMediaUri(mediaObjectUrl);
    }).catch((error: unknown) => {
      console.error('Impossible de lire le média local de la story.', error);
      if (active) {
        setFailed(true);
        if (story.type === 'video') onUnavailable?.();
      }
    });
    if (story.type === 'video' && story.localThumbnailUri) {
      void getPendingImagePlaybackUri(story.localThumbnailUri).then((uri) => {
        if (uri.startsWith('blob:')) thumbnailObjectUrl = uri;
        if (active) setThumbnailUri(uri);
        else if (thumbnailObjectUrl) releaseCachedMediaUri(thumbnailObjectUrl);
      }).catch((error: unknown) => {
        console.warn('Impossible de lire la miniature locale de la story.', error);
      });
    }
    return () => {
      active = false;
      if (mediaObjectUrl) releaseCachedMediaUri(mediaObjectUrl);
      if (thumbnailObjectUrl) releaseCachedMediaUri(thumbnailObjectUrl);
    };
  }, [onUnavailable, retryAttempt, story.id, story.localMediaUri, story.localThumbnailUri, story.type]);

  if (failed) {
    return (
      <StoryUnavailable
        thumbnailUri={thumbnailUri}
        onRetry={story.type === 'video' ? () => setRetryAttempt((value) => value + 1) : undefined}
      />
    );
  }
  if (!mediaUri) {
    return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#08120C' }}><ActivityIndicator color="#FFFFFF" /></View>;
  }
  if (story.type === 'photo') {
    return <Image source={{ uri: mediaUri }} resizeMode="contain" style={{ width: '100%', height: '100%' }} />;
  }
  return (
    <SharedVideo
      uri={mediaUri}
      posterUri={thumbnailUri}
      active={viewer}
      autoPlay={viewer && !paused}
      paused={paused}
      muted={muted}
      playbackBehavior={viewer ? 'story' : 'standard'}
      durationFallbackSeconds={story.durationSeconds ?? undefined}
      contentFit="contain"
      onDurationChange={onDurationChange}
      onProgressChange={viewer ? onProgressChange : undefined}
      onPlaybackStateChange={onPlaybackStateChange}
      onPlaybackEnd={onPlaybackEnd}
      onPlaybackError={onPlaybackError}
      style={{ flex: 1 }}
    />
  );
}

function StoryPhoto({ story, viewer = false }: { story: Story; viewer?: boolean }) {
  const [cachedUri, setCachedUri] = useState<string>();
  const [displayUri, setDisplayUri] = useState<string>();
  const [thumbnailUri, setThumbnailUri] = useState<string>();
  const [cacheChecked, setCacheChecked] = useState(false);
  const [portraitCover, setPortraitCover] = useState(false);
  const [imageLoading, setImageLoading] = useState(true);
  const [imageError, setImageError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const isOnline = useSyncStore((state) => state.isOnline);
  useEffect(() => {
    setCachedUri(undefined);
    setDisplayUri(undefined);
    setThumbnailUri(undefined);
    setCacheChecked(false);
    setPortraitCover(false);
    setImageLoading(true);
    setImageError(false);
    let active = true;
    let cachedObjectUri: string | undefined;
    let thumbnailObjectUri: string | undefined;
    if (isOnline !== false && story.mediaUrl) setDisplayUri(story.mediaUrl);
    const useCached = (uri: string) => {
      if (!active) {
        if (uri.startsWith('blob:')) releaseCachedMediaUri(uri);
        return;
      }
      cachedObjectUri = uri.startsWith('blob:') ? uri : undefined;
      setCachedUri(uri);
    };
    void getCachedMedia(`story-thumb:${story.id}`).then((thumbnail) => {
      if (!thumbnail) return;
      if (active) {
        thumbnailObjectUri = thumbnail.uri.startsWith('blob:') ? thumbnail.uri : undefined;
        setThumbnailUri(thumbnail.uri);
      } else if (thumbnail.uri.startsWith('blob:')) {
        releaseCachedMediaUri(thumbnail.uri);
      }
    }).catch((error: unknown) => console.warn('Impossible de lire la miniature de la story.', error));
    void getCachedMedia(`story:${story.id}`).then(async (cached) => {
      const legacyCached = cached ?? await getCachedMedia(story.id);
      if (legacyCached) {
        useCached(legacyCached.uri);
        if (active) setCacheChecked(true);
        void cacheStoryThumbnail(story.id, legacyCached.uri, 'photo').catch((error: unknown) => {
          console.warn('Impossible de mettre cette photo en miniature.', error);
        });
      }
      else if (isOnline !== false && story.mediaUrl) {
        void cacheStoryMedia(story.id, story.mediaUrl, 'photo').then(({ uri }) => {
          useCached(uri);
          void cacheStoryThumbnail(story.id, uri, 'photo').catch((error: unknown) => {
            console.warn('Impossible de mettre cette photo en miniature.', error);
          });
        }).catch((error: unknown) => {
          console.warn('Impossible de mettre cette photo en cache.', error);
        }).finally(() => {
          if (active) setCacheChecked(true);
        });
      } else if (active) setCacheChecked(true);
    }).catch((error: unknown) => {
      console.warn('Impossible de lire le cache photo.', error);
      if (active) setCacheChecked(true);
    });
    return () => {
      active = false;
      if (cachedObjectUri) releaseCachedMediaUri(cachedObjectUri);
      if (thumbnailObjectUri) releaseCachedMediaUri(thumbnailObjectUri);
    };
  }, [isOnline, story.id, story.mediaUrl]);
  useEffect(() => {
    if (displayUri) return;
    const source = cachedUri ?? (cacheChecked && isOnline !== false ? story.mediaUrl ?? undefined : undefined);
    if (source) setDisplayUri(source);
  }, [cacheChecked, cachedUri, displayUri, isOnline, story.mediaUrl]);
  const retryImage = async () => {
    setRetrying(true);
    try {
      const freshUrl = await getFreshStoryMediaUrl(story.id);
      await removeCachedMedia([`story:${story.id}`, story.id]);
      setCachedUri(undefined);
      setDisplayUri(freshUrl);
      setImageError(false);
      setImageLoading(true);
    } catch (error) {
      setImageError(true);
      console.warn('Impossible de réessayer la lecture de la story.', error);
    } finally {
      setRetrying(false);
    }
  };
  if (!displayUri) {
    if (!cacheChecked) {
      return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#FFFFFF" /></View>;
    }
    return <StoryUnavailable thumbnailUri={thumbnailUri} />;
  }
  return (
    <View style={{ flex: 1, backgroundColor: '#08120C' }}>
      {viewer ? (
        <Image
          accessible={false}
          source={{ uri: thumbnailUri ?? displayUri }}
          resizeMode="cover"
          blurRadius={24}
          style={[StyleSheet.absoluteFill, { opacity: 0.5 }]}
        />
      ) : null}
      <Image
        key={displayUri}
        source={{ uri: displayUri }}
        resizeMode={viewer && portraitCover ? 'cover' : 'contain'}
        onLoad={({ nativeEvent }) => {
          const source = nativeEvent.source;
          if (source?.width && source.height) {
            setPortraitCover(Math.abs(source.width / source.height - 9 / 16) < 0.02);
          }
          setImageLoading(false);
        }}
        onLoadStart={() => setImageLoading(true)}
        onError={() => {
          setImageLoading(false);
          setImageError(true);
        }}
        style={{ width: '100%', height: '100%', opacity: imageLoading || imageError ? 0 : 1 }}
      />
      {imageLoading ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <ActivityIndicator color="#FFFFFF" accessibilityLabel="Chargement de la photo" />
        </View>
      ) : null}
      {imageError ? (
        <View
          accessibilityRole="alert"
          style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', gap: spacing.sm, padding: spacing.lg }]}
        >
          <Text style={{ color: '#FFFFFF', textAlign: 'center' }}>Impossible de charger cette photo.</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Réessayer"
            disabled={retrying}
            onPress={() => void retryImage()}
            style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.md }}
          >
            {retrying
              ? <ActivityIndicator color="#FFFFFF" />
              : <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>}
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function StoryContent({
  story,
  viewer = false,
  paused = false,
  muted = false,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onUnavailable,
}: {
  story: Story;
  viewer?: boolean;
  paused?: boolean;
  muted?: boolean;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onUnavailable?: () => void;
}) {
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const [sharedPost, setSharedPost] = useState<Post | null>(null);
  const [sharedPostUnavailable, setSharedPostUnavailable] = useState(false);
  useEffect(() => {
    if (!story.sharedPostId || !accessToken) {
      setSharedPost(null);
      setSharedPostUnavailable(Boolean(story.sharedPostId));
      return;
    }
    let active = true;
    setSharedPostUnavailable(false);
    void postsApi.getById(story.sharedPostId, accessToken)
      .then((result) => {
        if (active) setSharedPost(result.post);
      })
      .catch(() => {
        if (active) setSharedPostUnavailable(true);
      });
    return () => { active = false; };
  }, [accessToken, story.sharedPostId]);
  if (story.sharedPostId) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.lg, backgroundColor: story.backgroundColor ?? palette.forest }}>
        {sharedPostUnavailable ? (
          <Text accessibilityRole="alert" style={{ color: '#FFFFFF', textAlign: 'center' }}>Cette publication n’est plus disponible</Text>
        ) : sharedPost ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Voir la publication" onPress={() => router.push({ pathname: '/p/[id]', params: { id: sharedPost.id } } as never)} style={{ width: '100%', maxWidth: 420, minHeight: 240, borderRadius: radii.lg, backgroundColor: '#FFFFFF', padding: spacing.md, gap: spacing.sm }}>
            <Text style={{ color: palette.forestDark, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{sharedPost.displayName}</Text>
            {sharedPost.body ? <Text numberOfLines={4} style={{ color: palette.forestDark }}>{sharedPost.body}</Text> : null}
            {sharedPost.media[0]?.thumbnailUrl || sharedPost.media[0]?.url ? (
              <Image source={{ uri: sharedPost.media[0].thumbnailUrl ?? sharedPost.media[0].url }} resizeMode="cover" style={{ width: '100%', height: 160, borderRadius: radii.md }} />
            ) : null}
            <View style={{ minHeight: 48, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: palette.forest, fontFamily: 'Inter_700Bold' }}>Voir la publication</Text>
            </View>
          </Pressable>
        ) : (
          <ActivityIndicator color="#FFFFFF" />
        )}
      </View>
    );
  }
  if ((story.type === 'photo' || story.type === 'video') && story.localMediaUri) {
    return (
      <LocalStoryMedia
        story={story}
        viewer={viewer}
        paused={paused}
        muted={muted}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onUnavailable={onUnavailable}
      />
    );
  }
  if ((story.type === 'photo' || story.type === 'video') && !story.mediaUrl) {
    return (
      <StoryMediaUnavailable
        story={story}
        viewer={viewer}
        paused={paused}
        muted={muted}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onUnavailable={story.type === 'video' ? onUnavailable : undefined}
      />
    );
  }
  if (story.mediaUrl && story.type === 'photo') {
    return <StoryPhoto story={story} viewer={viewer} />;
  }
  if (story.mediaUrl && story.type === 'video') {
    return (
      <StoryVideo
        id={story.id}
        uri={story.mediaUrl}
        thumbnailUrl={story.thumbnailUrl}
        viewer={viewer}
        paused={paused}
        muted={muted}
        durationFallbackSeconds={story.durationSeconds ?? undefined}
        onDurationChange={onDurationChange}
        onProgressChange={onProgressChange}
        onPlaybackStateChange={onPlaybackStateChange}
        onPlaybackEnd={onPlaybackEnd}
        onPlaybackError={onPlaybackError}
        onUnavailable={onUnavailable}
      />
    );
  }
  return (
    <View
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: spacing.xl,
        backgroundColor: story.backgroundColor ?? palette.forest,
      }}
    >
      {story.pattern === 'adinkra' ? (
        <Text accessibilityElementsHidden style={{ position: 'absolute', color: '#FFFFFF22', fontSize: 200 }}>✺</Text>
      ) : null}
      <Text
        style={{
          color: '#FFFFFF',
          textAlign: 'center',
          fontFamily: story.font === 'serif' ? 'Georgia' : 'Inter_600SemiBold',
          fontSize: 30,
          lineHeight: 42,
        }}
      >
        {story.text}
      </Text>
    </View>
  );
}

function StoryNextPreloader({ story, isOnline }: { story: Story; isOnline: boolean | null }) {
  useEffect(() => {
    if (!story.mediaUrl || isOnline === false) return;
    if (story.type === 'photo') {
      void cacheStoryMedia(story.id, story.mediaUrl, 'photo').catch((error: unknown) => {
        console.warn('Impossible de précharger la prochaine photo.', error);
      });
    } else if (story.type === 'video' && story.mediaUrl) {
      const thumbnail = story.thumbnailUrl
        ? cacheMedia(`story-thumb:${story.id}`, story.thumbnailUrl, `${story.id}-thumb.jpg`)
        : cacheStoryThumbnail(story.id, story.mediaUrl, 'video');
      void thumbnail.catch((error: unknown) => {
        console.warn('Impossible de précharger la miniature de la prochaine vidéo.', error);
      });
    }
  }, [isOnline, story.id, story.mediaUrl, story.thumbnailUrl, story.type]);
  if (story.type !== 'video' || !story.mediaUrl || isOnline === false) return null;
  return (
    <SharedVideo
      uri={story.mediaUrl}
      posterUri={story.thumbnailUrl}
      active={false}
      preloadMetadata
      style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
    />
  );
}

function StoryViewer({
  group,
  initialIndex,
  isMine,
  isOnline,
  onClose,
  onViewed,
  onDelete,
  onReply,
  onViews,
  onGroupChange,
}: {
  group: StoryGroup;
  initialIndex: number;
  isMine: boolean;
  isOnline: boolean | null;
  onClose: () => void;
  onViewed: (storyId: string) => void;
  onDelete: (story: Story) => void;
  onReply: (story: Story, text: string) => Promise<void>;
  onViews: (story: Story) => void;
  onGroupChange: (direction: -1 | 1) => void;
}) {
  const insets = useSafeAreaInsets();
  const [index, setIndex] = useState(
    Math.max(0, Math.min(initialIndex, Math.max(group.stories.length - 1, 0))),
  );
  const [progress, setProgress] = useState(0);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [reply, setReply] = useState('');
  const [replyInputHeight, setReplyInputHeight] = useState(44);
  const [replySelection, setReplySelection] = useState({ start: 0, end: 0 });
  const [replyFocused, setReplyFocused] = useState(false);
  const [replying, setReplying] = useState(false);
  const [error, setError] = useState('');
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [videoUnavailable, setVideoUnavailable] = useState(false);
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const replyInputRef = useRef<TextInput>(null);
  const videoEndHandled = useRef(false);
  const playbackElapsed = useRef(0);
  const activeStory = group.stories[index];
  const storedVideoDurationSeconds = typeof activeStory?.durationSeconds === 'number'
    && Number.isFinite(activeStory.durationSeconds)
    && activeStory.durationSeconds > 0
    ? activeStory.durationSeconds
    : undefined;
  const videoHasKnownDuration = Boolean(
    (videoDuration !== null && Number.isFinite(videoDuration) && videoDuration > 0)
      || storedVideoDurationSeconds,
  );
  const durationMs = 5000;
  const playbackPaused = paused || replyFocused || keyboardVisible || replying;
  const storyPlaybackPaused = playbackPaused
    || activeStory?.type === 'video' && (!videoReady || !videoHasKnownDuration);
  const replyLineHeight = Math.ceil(typography.body * 1.35 * PixelRatio.getFontScale());
  const minReplyInputHeight = Math.max(44, replyLineHeight + spacing.xs * 2);
  const maxReplyInputHeight = Math.max(
    minReplyInputHeight,
    replyLineHeight * 5 + spacing.xs * 2,
  );
  const longPressed = useRef(false);
  const dragY = useRef(0);

  const closeViewer = useCallback(() => {
    replyInputRef.current?.blur();
    Keyboard.dismiss();
    onClose();
  }, [onClose]);

  const changeIndex = useCallback((next: number) => {
    if (next < 0) {
      onGroupChange(-1);
      return;
    }
    if (next >= group.stories.length) {
      onGroupChange(1);
      return;
    }
    setVideoDuration(null);
    setVideoReady(false);
    setVideoUnavailable(false);
    videoEndHandled.current = false;
    playbackElapsed.current = 0;
    setIndex(next);
    setProgress(0);
  }, [group.stories.length, index, onGroupChange]);

  const onVideoProgress = useCallback((nextProgress: number) => {
    if (videoReady) setProgress(Math.max(0, Math.min(100, nextProgress * 100)));
  }, [videoReady]);
  const onVideoDuration = useCallback((duration: number) => {
    if (Number.isFinite(duration) && duration > 0) setVideoDuration(duration);
  }, []);
  const onVideoPlaybackStateChange = useCallback((ready: boolean) => {
    setVideoReady(ready);
    if (ready) setVideoUnavailable(false);
  }, []);
  const onVideoUnavailable = useCallback(() => setVideoUnavailable(true), []);
  const onVideoPlaybackEnd = useCallback(() => {
    if (!videoReady || videoEndHandled.current) return;
    videoEndHandled.current = true;
    changeIndex(index + 1);
  }, [changeIndex, index, videoReady]);
  const onVideoPlaybackError = useCallback(() => {
    setVideoReady(false);
    setVideoUnavailable(true);
  }, []);

  useEffect(() => {
    if (!activeStory || isMine) return;
    onViewed(activeStory.id);
  }, [activeStory?.id, isMine, onViewed]);

  useEffect(() => {
    if (!keyboardVisible) setReplyFocused(false);
  }, [keyboardVisible]);

  useEffect(() => {
    if (!activeStory || playbackPaused || activeStory.type === 'video') return;
    let lastTick = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      playbackElapsed.current += now - lastTick;
      lastTick = now;
      const nextProgress = Math.min(100, (playbackElapsed.current / durationMs) * 100);
      setProgress(nextProgress);
      if (playbackElapsed.current >= durationMs) changeIndex(index + 1);
    }, 100);
    return () => clearInterval(timer);
  }, [activeStory?.id, activeStory?.type, changeIndex, durationMs, index, playbackPaused]);

  const panResponder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => gesture.dy > 14 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
    onPanResponderMove: (_event, gesture) => { dragY.current = gesture.dy; },
    onPanResponderRelease: (_event, gesture) => {
      if (gesture.dy > 120) closeViewer();
      dragY.current = 0;
    },
  }), [closeViewer]);

  const sendReply = async (text: string) => {
    const normalizedText = text.trim();
    if (!activeStory || !normalizedText || replying) return;
    setReplying(true);
    setError('');
    try {
      await onReply(activeStory, normalizedText);
      setReply('');
      setReplySelection({ start: 0, end: 0 });
      setReplyInputHeight(minReplyInputHeight);
      replyInputRef.current?.blur();
      setReplyFocused(false);
      Keyboard.dismiss();
    } catch (sendError) {
      setError(getApiErrorMessage(sendError, 'Impossible d’envoyer ta réponse.'));
    } finally {
      setReplying(false);
    }
  };

  if (!activeStory) return null;
  const nextStory = group.stories[index + 1];
  return (
    <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={closeViewer}>
      <View {...panResponder.panHandlers} style={{ flex: 1, backgroundColor: '#08120C' }}>
        <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
          <StoryContent
            key={activeStory.id}
            story={activeStory}
            viewer
            paused={storyPlaybackPaused}
            muted={muted}
            onDurationChange={onVideoDuration}
            onProgressChange={onVideoProgress}
            onPlaybackStateChange={onVideoPlaybackStateChange}
            onPlaybackEnd={onVideoPlaybackEnd}
            onPlaybackError={onVideoPlaybackError}
            onUnavailable={onVideoUnavailable}
          />
        </View>
        {nextStory ? <StoryNextPreloader key={nextStory.id} story={nextStory} isOnline={isOnline} /> : null}
        <View style={{ position: 'absolute', top: insets.top + 8, left: spacing.md, right: spacing.md, zIndex: 3, flexDirection: 'row', gap: 3 }}>
          {group.stories.map((story, storyIndex) => (
            <View key={story.id} style={{ height: 3, flex: 1, overflow: 'hidden', borderRadius: radii.pill, backgroundColor: '#FFFFFF66' }}>
              <View style={{
                width: storyIndex < index ? '100%' : storyIndex === index ? `${progress}%` : '0%',
                height: '100%',
                backgroundColor: '#FFFFFF',
              }} />
            </View>
          ))}
        </View>
        <View style={{ position: 'absolute', top: insets.top + 20, left: spacing.lg, right: spacing.md, zIndex: 3, flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
          <Avatar name={group.displayName} initials={initials(group.displayName)} source={group.avatarUrl ? { uri: group.avatarUrl } : undefined} size={38} />
          <View style={{ flex: 1 }}>
            <Username name={group.displayName} isVerified={group.isVerified} textStyle={{ color: '#FFFFFF', fontFamily: 'Inter_600SemiBold' }} />
            <Text style={{ color: '#D5DED7', fontSize: typography.caption }}>{timeLabel(activeStory.createdAt)}</Text>
          </View>
          {isMine ? (
            <>
              <Pressable accessibilityRole="button" accessibilityLabel={`Voir les ${activeStory.viewCount} vues`} onPress={() => onViews(activeStory)} style={{ minHeight: 42, justifyContent: 'center', paddingHorizontal: spacing.sm }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                  <AppIcon name="status" size={16} color="#FFFFFF" />
                  <Text style={{ color: '#FFFFFF' }}>{activeStory.viewCount}</Text>
                </View>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="Supprimer la story" onPress={() => onDelete(activeStory)} style={{ minHeight: 42, justifyContent: 'center', paddingHorizontal: spacing.sm }}>
                <AppIcon name="more" color="#FFFFFF" />
              </Pressable>
            </>
          ) : null}
          {activeStory.type === 'video' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={muted ? 'Activer le son de la story' : 'Couper le son de la story'}
              accessibilityState={{ selected: !muted }}
              onPress={() => setMuted((current) => !current)}
              style={{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center' }}
            >
              <AppIcon name={muted ? 'speakerMuted' : 'speaker'} size={20} color="#FFFFFF" />
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Fermer la story" onPress={closeViewer} style={{ width: 38, height: 42, alignItems: 'center', justifyContent: 'center' }}>
            <AppIcon name="close" color="#FFFFFF" size={24} />
          </Pressable>
        </View>

        {videoUnavailable ? (
          <View pointerEvents="box-none" style={{ position: 'absolute', zIndex: 4, left: 0, right: 0, bottom: insets.bottom + 130, alignItems: 'center' }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Story suivante"
              onPress={() => changeIndex(index + 1)}
              style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.lg, borderRadius: radii.pill, backgroundColor: '#00000099' }}
            >
              <Text style={{ color: '#FFFFFF' }}>Suivante</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Pressable
              onPress={() => {
                if (longPressed.current) {
                  longPressed.current = false;
                  setPaused(false);
                  return;
                }
                changeIndex(index - 1);
              }}
              onPressIn={() => { longPressed.current = false; }}
              onLongPress={() => { longPressed.current = true; setPaused(true); }}
              onPressOut={() => {
                if (longPressed.current) setPaused(false);
              }}
              style={{ position: 'absolute', zIndex: 2, top: insets.top + 64, bottom: insets.bottom + 125, left: 0, width: '32%' }}
              accessibilityRole="button"
              accessibilityLabel="Story précédente"
            />
            <Pressable
              onPress={() => {
                if (longPressed.current) {
                  longPressed.current = false;
                  setPaused(false);
                  return;
                }
                changeIndex(index + 1);
              }}
              onPressIn={() => { longPressed.current = false; }}
              onLongPress={() => { longPressed.current = true; setPaused(true); }}
              onPressOut={() => {
                if (longPressed.current) setPaused(false);
              }}
              style={{ position: 'absolute', zIndex: 2, top: insets.top + 64, bottom: insets.bottom + 125, right: 0, width: '68%' }}
              accessibilityRole="button"
              accessibilityLabel="Story suivante"
            />
          </>
        )}

        <View style={{ flex: 1 }} />
        {!isMine && isOnline !== false ? (
          <ChatKeyboardStickyView
            offset={{ closed: -insets.bottom, opened: 0 }}
            style={{ zIndex: 4 }}
          >
            <View>
              {activeStory.caption ? (
                <Text style={{ color: '#FFFFFF', textAlign: 'center', paddingHorizontal: spacing.xl, paddingVertical: spacing.xs, backgroundColor: '#00000055' }}>
                  {activeStory.caption}
                </Text>
              ) : null}
              {error ? <Text accessibilityRole="alert" style={{ color: '#FFD5D2', textAlign: 'center', padding: spacing.xs, backgroundColor: '#00000077' }}>{error}</Text> : null}
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: spacing.md, backgroundColor: '#00000044' }}>
                {QUICK_REACTIONS.map((emoji) => (
                  <Pressable key={emoji} accessibilityRole="button" accessibilityLabel={`Réagir ${emoji}`} disabled={replying} onPress={() => void sendReply(emoji)} style={{ minWidth: 38, minHeight: 40, alignItems: 'center', justifyContent: 'center' }}>
                    <Text style={{ fontSize: 22 }}>{emoji}</Text>
                  </Pressable>
                ))}
              </View>
              <ChatInputBar
                variant="story-reply"
                inputRef={replyInputRef}
                value={reply}
                inputHeight={replyInputHeight}
                minInputHeight={minReplyInputHeight}
                maxInputHeight={maxReplyInputHeight}
                inputLineHeight={replyLineHeight}
                selection={replySelection}
                emojiVisible={false}
                isLoading={replying}
                isRecording={false}
                isRecordingLocked={false}
                placeholder="Répondre…"
                inputAccessibilityLabel="Répondre à la story"
                inputAccessibilityHint="Saisis une réponse à cette story. Jusqu’à cinq lignes visibles, puis défilement."
                onChangeText={setReply}
                onSelectionChange={setReplySelection}
                onInputFocus={() => setReplyFocused(true)}
                onInputBlur={() => setReplyFocused(false)}
                onInputContentSizeChange={(height) => setReplyInputHeight(
                  Math.min(maxReplyInputHeight, Math.max(minReplyInputHeight, height)),
                )}
                onSend={() => void sendReply(reply)}
              />
            </View>
          </ChatKeyboardStickyView>
        ) : isMine ? (
          <View style={{ position: 'absolute', zIndex: 4, left: 0, right: 0, bottom: insets.bottom + spacing.md, paddingHorizontal: spacing.lg }}>
            {activeStory.caption ? (
              <Text style={{ color: '#FFFFFF', textAlign: 'center', paddingHorizontal: spacing.xl, paddingVertical: spacing.sm, backgroundColor: '#00000055' }}>
                {activeStory.caption}
              </Text>
            ) : null}
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: spacing.sm }}>
              <Pressable accessibilityRole="button" accessibilityLabel="Story précédente" onPress={() => changeIndex(index - 1)} style={{ minHeight: 44, justifyContent: 'center' }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                  <AppIcon name="back" size={16} color="#FFFFFF" />
                  <Text style={{ color: '#FFFFFF' }}>Précédente</Text>
                </View>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="Story suivante" onPress={() => changeIndex(index + 1)} style={{ minHeight: 44, justifyContent: 'center' }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                  <Text style={{ color: '#FFFFFF' }}>Suivante</Text>
                  <AppIcon name="chevronRight" size={16} color="#FFFFFF" />
                </View>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={{ position: 'absolute', zIndex: 4, left: 0, right: 0, bottom: insets.bottom + spacing.md }}>
            {activeStory.caption ? (
              <Text style={{ color: '#FFFFFF', textAlign: 'center', paddingHorizontal: spacing.xl, paddingVertical: spacing.sm, backgroundColor: '#00000055' }}>
                {activeStory.caption}
              </Text>
            ) : null}
            <Text
              accessibilityRole="text"
              style={{ color: '#D5DED7', textAlign: 'center', paddingHorizontal: spacing.lg, paddingVertical: spacing.md, backgroundColor: '#00000055' }}
            >
              Les réponses et réactions seront disponibles avec une connexion.
            </Text>
          </View>
        )}
      </View>
    </Modal>
  );
}

export function StoriesScreen() {
  useDateTimeRefresh();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const isOnline = useSyncStore((state) => state.isOnline);
  const isSyncing = useSyncStore((state) => state.isSyncing);
  const [feed, setFeed] = useState<StoryFeed>({ myStories: [], recent: [], viewed: [] });
  const [lastStorySyncAt, setLastStorySyncAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [syncUnavailable, setSyncUnavailable] = useState(false);
  const [composerVisible, setComposerVisible] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [text, setText] = useState('');
  const [caption, setCaption] = useState('');
  const [backgroundColor, setBackgroundColor] = useState(STORY_COLORS[0]);
  const [pattern, setPattern] = useState<'none' | 'adinkra'>('none');
  const [font, setFont] = useState<'sans' | 'serif' | 'rounded'>('sans');
  const [selectedMedia, setSelectedMedia] = useState<SelectedMedia | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [submitError, setSubmitError] = useState('');
  const [toast, setToast] = useState('');
  const [viewerGroup, setViewerGroup] = useState<StoryGroup | null>(null);
  const [viewerIndex, setViewerIndex] = useState(0);
  const [cameraMode, setCameraMode] = useState<'photo' | 'video' | null>(null);
  const [privacyVisible, setPrivacyVisible] = useState(false);
  const [privacyMode, setPrivacyMode] = useState<'contacts' | 'except' | 'selected'>('contacts');
  const [contacts, setContacts] = useState<{ id: string; displayName: string; isVerified: boolean; avatarUrl: string | null }[]>([]);
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [privacyError, setPrivacyError] = useState('');
  const [viewsVisible, setViewsVisible] = useState(false);
  const [viewers, setViewers] = useState<{ id: string; displayName: string | null; isVerified: boolean; avatarUrl: string | null; viewedAt: string | null }[]>([]);
  const [viewsError, setViewsError] = useState('');
  const [storyForViews, setStoryForViews] = useState<Story | null>(null);
  const [storyToDelete, setStoryToDelete] = useState<Story | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const isWide = width >= 720;
  const contentWidth = Math.min(width, isWide ? 620 : width);

  const getVisibleLocalFeed = useCallback(async () => {
    if (!user?.id) return null;
    const [localFeed, outbox] = await Promise.all([
      getLocalStoryFeed(user.id),
      getStoryPublishOutbox(user.id),
    ]);
    const pendingStories = outbox.map((item) => ({
      ...item.story,
      uploadState: item.status,
      uploadProgress: item.progress,
      uploadError: item.lastError,
    }));
    return mergePendingMyStories(localFeed, pendingStories);
  }, [user?.id]);

  const readLocalFeed = useCallback(async () => {
    if (!user?.id) return;
    const [localFeed, lastUpdated] = await Promise.all([
      getVisibleLocalFeed(),
      getLastStorySyncAt(),
    ]);
    if (!localFeed) return;
    setFeed(localFeed);
    setLastStorySyncAt(lastUpdated);
  }, [getVisibleLocalFeed, user?.id]);

  const prefetchUnseenStories = useCallback(async () => {
    if (isOnline !== true || !user?.id) return;
    if (await getLocalPreference('autoDownloadStories') !== true) return;
    const network = await Network.getNetworkStateAsync();
    if (network.type !== Network.NetworkStateType.WIFI) return;
    const localFeed = await getLocalStoryFeed(user.id);
    const stories = localFeed.recent
      .flatMap((group) => group.stories)
      .filter((story) => !story.viewed && story.mediaUrl)
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt))
      .slice(0, 5);
    for (const story of stories) {
      if (!story.mediaUrl) continue;
      try {
        if (story.type === 'video') {
          if (story.thumbnailUrl) {
            await cacheMedia(`story-thumb:${story.id}`, story.thumbnailUrl, `${story.id}-thumb.jpg`);
          }
          continue;
        }
        const cached = await cacheStoryMedia(
          story.id,
          story.mediaUrl,
          'photo',
        );
        await cacheStoryThumbnail(story.id, cached.uri, 'photo');
      } catch (error) {
        console.warn('Le préchargement Wi-Fi de cette story a échoué.', error);
      }
    }
  }, [isOnline, user?.id]);

  const refresh = useCallback(async (
    pull = false,
    diagnosticAction?: ClientActionDiagnostic,
  ) => {
    if (!accessToken || !user?.id) return;
    if (pull) setRefreshing(true);
    let localFeedAvailable = false;
    try {
      await readLocalFeed();
      localFeedAvailable = true;
      setLoadError('');
    } catch (error) {
      setLoadError('Les stories enregistrées sur cet appareil n’ont pas pu être lues.');
      console.error('Impossible de lire le fil local des stories.', error);
    }
    if (isOnline === true) {
      try {
        const previousSyncAt = await getLastStorySyncAt();
        await refreshStoriesNow(diagnosticAction);
        const currentSyncAt = await getLastStorySyncAt();
        setSyncUnavailable(previousSyncAt === currentSyncAt);
        if (previousSyncAt !== currentSyncAt && currentSyncAt) {
          AccessibilityInfo.announceForAccessibility('Statuts mis à jour');
        }
      } catch (error) {
        setSyncUnavailable(true);
        if (__DEV__) {
          console.warn('[stories-sync] Refresh failed; keeping the local feed.', {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        }
      }
      if (localFeedAvailable) {
        try {
          await readLocalFeed();
          setLoadError('');
        } catch (error) {
          setLoadError('Les stories enregistrées sur cet appareil n’ont pas pu être lues.');
          console.error('Impossible de relire le fil local des stories.', error);
        }
      }
      void prefetchUnseenStories().catch((error: unknown) => {
        console.warn('Le préchargement des stories a échoué.', error);
      });
    }
    setLoading(false);
    setRefreshing(false);
  }, [accessToken, getVisibleLocalFeed, isOnline, prefetchUnseenStories, readLocalFeed, user?.id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let active = true;
    const reload = () => {
      if (!user?.id) return;
      void Promise.all([
        getVisibleLocalFeed(),
        getLastStorySyncAt(),
      ]).then(([localFeed, lastUpdated]) => {
        if (!active) return;
        if (!localFeed) return;
        setFeed(localFeed);
        setLastStorySyncAt(lastUpdated);
        setLoadError('');
        setLoading(false);
      }).catch((error: unknown) => {
        console.error('Impossible de lire le fil local des stories.', error);
        if (active) {
          setLoadError('Les stories enregistrées sur cet appareil n’ont pas pu être lues.');
          setLoading(false);
        }
      });
    };
    const unsubscribe = subscribeLocalChanges(reload);
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      reload();
      if (isOnline === true) void refresh();
    });
    return () => {
      active = false;
      unsubscribe();
      appStateSubscription.remove();
    };
  }, [getVisibleLocalFeed, isOnline, refresh, user?.id]);

  const mineGroup = useMemo<StoryGroup | null>(() => {
    if (!feed.myStories.length || !user) return null;
    return {
      id: user.id,
      displayName: user.displayName,
      isVerified: user.isVerified ?? false,
      avatarUrl: user.avatarUrl ?? null,
      hasUnseen: false,
      stories: feed.myStories,
    };
  }, [feed.myStories, user]);

  const viewerGroups = useMemo(
    () => [mineGroup, ...feed.recent, ...feed.viewed].filter((group): group is StoryGroup => Boolean(group)),
    [feed.recent, feed.viewed, mineGroup],
  );
  const openViewer = (group: StoryGroup, startIndex = 0) => {
    setViewerGroup(group);
    setViewerIndex(startIndex);
  };
  const changeViewerGroup = (direction: -1 | 1) => {
    if (!viewerGroup) return;
    const currentIndex = viewerGroups.findIndex((group) => group.id === viewerGroup.id);
    if (currentIndex < 0) {
      setViewerGroup(null);
      void refresh(true);
      return;
    }
    const nextGroup = viewerGroups[currentIndex + direction];
    if (!nextGroup) {
      setViewerGroup(null);
      void refresh(true);
      return;
    }
    setViewerGroup(nextGroup);
    setViewerIndex(direction > 0 ? 0 : nextGroup.stories.length - 1);
  };

  const pickMedia = async (kind?: 'photo' | 'video') => {
    setSubmitError('');
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: kind === 'photo' ? ['images'] : kind === 'video' ? ['videos'] : ['images', 'videos'],
        allowsEditing: false,
        quality: 1,
        videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
        videoMaxDuration: 30,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset?.uri) {
        setSubmitError('Aucun média n’a été sélectionné.');
        return;
      }
      const type = asset.type === 'video' ? 'video' : 'photo';
      const size = asset.fileSize ?? asset.file?.size ?? 0;
      const max = type === 'photo' ? 50 * 1024 * 1024 : VIDEO_MAX_BYTES;
      if (size > max) {
        setSubmitError(`Le média dépasse la limite de ${type === 'photo' ? '10' : '25'} Mo.`);
        return;
      }
      const durationSeconds = type === 'video' ? Math.ceil((asset.duration ?? 0) / 1000) : 0;
      if (type === 'video' && durationSeconds > 30) {
        setSubmitError('Une story vidéo ne peut pas dépasser 30 secondes.');
        return;
      }
      const contentType = type === 'photo'
        ? asset.mimeType && ['image/jpeg', 'image/png', 'image/webp'].includes(asset.mimeType)
          ? asset.mimeType
          : 'image/jpeg'
        : asset.mimeType === 'video/quicktime' ? 'video/quicktime' : 'video/mp4';
      setSelectedMedia({
        uri: asset.uri,
        type,
        contentType,
        size,
        width: asset.width,
        height: asset.height,
        durationSeconds: durationSeconds || (type === 'video' ? 1 : 0),
        name: asset.fileName ?? (type === 'video' ? 'story.mp4' : 'story.jpg'),
        file: asset.file,
      });
      setTextMode(false);
      setPreviewing(false);
    } catch (error) {
      setSubmitError(getApiErrorMessage(error, 'Impossible d’ouvrir la galerie.'));
    }
  };

  const openCamera = async (mode: 'photo' | 'video') => {
    setSubmitError('');
    if (Platform.OS === 'web') {
      await pickMedia(mode);
      return;
    }
    try {
      const available = await CameraView.isAvailableAsync();
      if (!available) {
        await pickMedia(mode);
        return;
      }
      setCameraMode(mode);
    } catch (error) {
      setSubmitError(getApiErrorMessage(error, 'La caméra est indisponible. Choisis un fichier à la place.'));
    }
  };

  const acceptCameraMedia = (media: SelectedMedia) => {
    const maxBytes = media.type === 'photo' ? 50 * 1024 * 1024 : VIDEO_MAX_BYTES;
    if (media.size > maxBytes) {
      setSubmitError(`Le média dépasse la limite de ${media.type === 'photo' ? '10' : '25'} Mo.`);
    } else {
      setSelectedMedia(media);
      setTextMode(false);
      setPreviewing(false);
    }
    setCameraMode(null);
  };

  const closeComposer = (force = false) => {
    if (publishing && !force) return;
    setComposerVisible(false);
    setText('');
    setCaption('');
    setSelectedMedia(null);
    setTextMode(false);
    setPreviewing(false);
    setSubmitError('');
  };

  const publish = async () => {
    if (!accessToken || !user?.id) return;
    if (textMode && isOnline === false) {
      setSubmitError('La publication d’une story nécessite une connexion Internet.');
      return;
    }
    const action = beginClientAction('story-publish');
    let outcome: 'success' | 'error' | 'cancelled' = 'success';
    setPublishing(true);
    setSubmitError('');
    setUploadProgress(0);
    let publishedStory: Story | undefined;
    let queuedMedia = false;
    try {
      if (textMode) {
        if (!text.trim()) {
          outcome = 'error';
          setSubmitError('Écris le texte de ta story.');
          return;
        }
        publishedStory = await storyApi.createText(
          { text: text.trim(), caption: caption.trim(), backgroundColor, pattern, font },
          accessToken,
          action,
        );
      } else if (selectedMedia) {
        const prepared = await prepareMediaForUpload({
          type: selectedMedia.type === 'photo' ? 'image' : 'video',
          uri: selectedMedia.uri,
          mimeType: selectedMedia.contentType,
          size: selectedMedia.size,
          width: selectedMedia.width,
          height: selectedMedia.height,
          durationSeconds: selectedMedia.durationSeconds || undefined,
        }, selectedMedia.file, {
          maxImageBytes: 50 * 1024 * 1024,
          maxStoredImageBytes: PHOTO_MAX_BYTES,
          imageCompressionThresholdBytes: PHOTO_MAX_BYTES,
          maxVideoBytes: VIDEO_MAX_BYTES,
        });
        let thumbnail: Awaited<ReturnType<typeof createVideoStoryThumbnail>> | undefined;
        let persistedMediaUri: string | undefined;
        let persistedPreviewUri: string | undefined;
        let persistedThumbnailUri: string | undefined;
        try {
          if (selectedMedia.type === 'video') thumbnail = await createVideoStoryThumbnail(prepared.uri);
          const storyId = Crypto.randomUUID();
          const mediaUri = selectedMedia.type === 'video'
            ? await persistPendingVideo(storyId, selectedMedia.name, prepared.uri)
            : await persistPendingImage(storyId, 0, prepared.uri);
          persistedMediaUri = mediaUri;
          const preserveOriginalPreview = selectedMedia.type === 'photo'
            && prepared.compressed
            && ['image/jpeg', 'image/png', 'image/webp'].includes(selectedMedia.contentType);
          const previewUri = preserveOriginalPreview
            ? await persistPendingImage(storyId, 2, selectedMedia.uri)
            : mediaUri;
          persistedPreviewUri = previewUri;
          const thumbnailUri = thumbnail
            ? await persistPendingImage(storyId, 1, thumbnail.uri)
            : undefined;
          persistedThumbnailUri = thumbnailUri;
          const createdAt = new Date().toISOString();
          const pendingStory: Story = {
            id: storyId,
            userId: user?.id ?? '',
            displayName: user?.displayName ?? 'Moi',
            isVerified: user?.isVerified ?? false,
            avatarUrl: user?.avatarUrl ?? null,
            type: selectedMedia.type,
            text: null,
            caption: caption.trim() || null,
            mediaUrl: null,
            thumbnailUrl: null,
            mediaSize: prepared.size,
            width: prepared.width || thumbnail?.width || selectedMedia.width,
            height: prepared.height || thumbnail?.height || selectedMedia.height,
            thumbnailSize: null,
            backgroundColor: null,
            pattern: null,
            font: null,
            durationSeconds: selectedMedia.type === 'video' ? selectedMedia.durationSeconds : null,
            createdAt,
            expiresAt: '9999-12-31T23:59:59.999Z',
            viewed: false,
            viewCount: 0,
            localMediaUri: previewUri,
            localThumbnailUri: thumbnailUri,
            uploadState: isOnline === false ? 'queued' : 'uploading',
            uploadProgress: 0,
            idempotencyKey: storyId,
          };
          const outboxItem: StoryPublishOutboxItem = {
            id: storyId,
            userId: user?.id ?? '',
            story: pendingStory,
            media: {
              type: selectedMedia.type,
              uri: mediaUri,
              thumbnailUri,
              fileName: selectedMedia.name,
              contentType: prepared.mimeType,
              size: prepared.size,
              width: pendingStory.width ?? selectedMedia.width,
              height: pendingStory.height ?? selectedMedia.height,
              durationSeconds: selectedMedia.durationSeconds,
            },
            caption: caption.trim(),
            idempotencyKey: storyId,
            status: isOnline === false ? 'queued' : 'uploading',
            progress: 0,
            attempts: 0,
            createdAt,
          };
          await saveStoryPublishOutbox(outboxItem);
          publishedStory = pendingStory;
          queuedMedia = true;
        } catch (error) {
          try {
            if (selectedMedia.type === 'video') {
              if (persistedMediaUri) {
                await removePendingVideo({
                  uri: persistedMediaUri,
                  thumbnailUri: persistedThumbnailUri ?? '',
                });
              }
              if (persistedPreviewUri && persistedPreviewUri !== persistedMediaUri) {
                await removePendingVideo({
                  uri: persistedPreviewUri,
                  thumbnailUri: '',
                });
              }
            } else {
              if (persistedMediaUri) await removePendingImage(persistedMediaUri);
              if (persistedPreviewUri && persistedPreviewUri !== persistedMediaUri) {
                await removePendingImage(persistedPreviewUri);
              }
              if (persistedThumbnailUri) await removePendingImage(persistedThumbnailUri);
            }
          } catch (cleanupError) {
            console.error('Impossible de nettoyer les médias locaux de cette story.', cleanupError);
          }
          throw error;
        } finally {
          if (thumbnail?.uri.startsWith('blob:')) URL.revokeObjectURL(thumbnail.uri);
          else if (thumbnail && Platform.OS !== 'web') {
            const temporaryThumbnail = new ExpoFile(thumbnail.uri);
            if (temporaryThumbnail.exists) temporaryThumbnail.delete();
          }
          if (prepared.compressed && prepared.uri !== selectedMedia.uri) {
            if (prepared.uri.startsWith('blob:')) URL.revokeObjectURL(prepared.uri);
            else if (Platform.OS !== 'web') {
              const temporary = new ExpoFile(prepared.uri);
              if (temporary.exists) temporary.delete();
            }
          }
        }
      } else {
        outcome = 'error';
        setSubmitError('Choisis une photo, une vidéo ou un fond texte.');
        return;
      }
      logClientAction(action, 'post-processing-start');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
      closeComposer(true);
      const story = publishedStory;
      if (story) {
        setFeed((current) => upsertMyStory(current, story));
      }
      if (queuedMedia) wakeSync();
      setToast(queuedMedia
        ? isOnline === false ? 'Story en attente de connexion' : 'Envoi de la story…'
        : 'Story publiée');
      setTimeout(() => setToast(''), 2400);
      logClientAction(action, 'success-toast-shown');
      try {
        if (story && !queuedMedia) {
          const snapshot = await storyApi.sync(accessToken, 0, undefined, action);
          await saveStorySnapshot(snapshot, story.userId);
          await readLocalFeed();
          setLastStorySyncAt(snapshot.serverTime);
          setSyncUnavailable(false);
          setLoadError('');
          void prefetchUnseenStories().catch((error: unknown) => {
            console.warn('Le préchargement des stories a échoué.', error);
          });
        }
        logClientAction(action, 'post-processing-finished');
      } catch (error) {
        if (story && !queuedMedia) wakeSync();
        console.warn('La story est publiée, mais le fil local n’a pas pu être actualisé.', error);
      }
    } catch (error) {
      outcome = 'error';
      const message = error instanceof ApiClientError && error.status !== undefined && error.status >= 500
        ? `${error.message}${error.requestId ? ` (${error.requestId})` : ''}`
        : getApiErrorMessage(error, 'Impossible de publier la story.');
      logClientAction(action, message ? 'error-presented' : 'error-suppressed', {
        code: error instanceof ApiClientError ? error.code : undefined,
        status: error instanceof ApiClientError ? error.status : undefined,
        requestId: error instanceof ApiClientError ? error.requestId : undefined,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setSubmitError(message);
    } finally {
      setPublishing(false);
      finishClientAction(action, outcome);
    }
  };

  const markViewed = useCallback((storyId: string) => {
    if (!user?.id) return;
    const story = [...feed.recent, ...feed.viewed]
      .flatMap((group) => group.stories)
      .find((item) => item.id === storyId);
    if (!story || story.viewed) return;
    void queueStoryView(storyId, user.id)
      .then(() => {
        setFeed((current) => {
        const newlyViewed: StoryGroup[] = [];
        const recent = current.recent.map((group) => ({
          ...group,
          stories: group.stories.map((story) => story.id === storyId ? { ...story, viewed: true } : story),
        })).filter((group) => {
          const hasUnseen = group.stories.some((story) => !story.viewed);
          if (!hasUnseen) newlyViewed.push({ ...group, hasUnseen: false });
          return hasUnseen;
        }).map((group) => ({ ...group, hasUnseen: true }));
        const viewedById = new Map<string, StoryGroup>();
        for (const group of [...current.viewed, ...newlyViewed]) {
          const previous = viewedById.get(group.id);
          viewedById.set(group.id, previous
            ? { ...group, stories: [...previous.stories, ...group.stories.filter((story) => !previous.stories.some((item) => item.id === story.id))] }
            : group);
        }
        return { ...current, recent, viewed: [...viewedById.values()] };
        });
        if (isOnline === true) wakeSync();
      })
      .catch((error: unknown) => console.error('Impossible d’enregistrer la vue locale de la story.', error));
  }, [feed.recent, feed.viewed, isOnline, user?.id]);

  const sendStoryReply = async (story: Story, textValue: string) => {
    if (!accessToken || !user) return;
    if (textValue.length > 4000) throw new ApiClientError('MESSAGE_TOO_LONG', 'La réponse dépasse 4 000 caractères.');
    const conversation = await conversationApi.createFromUser({ userId: story.userId }, accessToken);
    await saveConversation(conversation);
    const previewText = story.text ?? story.caption ?? (story.type === 'video' ? 'Vidéo' : 'Photo');
    const message = await conversationApi.sendMessage(conversation.id, {
      clientMessageId: Crypto.randomUUID(),
      text: textValue,
      storyId: story.id,
    }, accessToken);
    await saveMessages([message]);
    await refreshLocalConversationSummary(conversation.id);
    void Haptics.selectionAsync().catch((error: unknown) => console.warn('Retour haptique indisponible.', error));
    setToast(QUICK_REACTIONS.includes(textValue) ? `${textValue} envoyé` : `Réponse à « ${previewText.slice(0, 36)} » envoyée`);
    setTimeout(() => setToast(''), 2200);
  };

  const showViews = async (story: Story) => {
    if (!accessToken) return;
    setStoryForViews(story);
    setViewsError('');
    setViewers([]);
    setViewsVisible(true);
    if (isOnline === false) {
      setViewsError('Les détails des vues nécessitent une connexion.');
      return;
    }
    try {
      const result = await storyApi.listViews(story.id, accessToken);
      setViewers(result.viewers);
    } catch (error) {
      setViewsError(getApiErrorMessage(error, 'Impossible de charger les vues.'));
    }
  };

  const deleteStory = (story: Story) => {
    setStoryToDelete(story);
  };

  const retryPendingStory = async (story: Story) => {
    if (!user?.id) return;
    try {
      const item = (await getStoryPublishOutbox(user.id)).find((candidate) => candidate.id === story.id);
      if (!item) throw new Error('Cet envoi n’est plus présent dans la file locale.');
      await saveStoryPublishOutbox({ ...item, status: 'queued', progress: 0, lastError: undefined });
      setSubmitError('');
      wakeSync();
    } catch (error) {
      console.error('Impossible de relancer l’envoi de la story.', error);
      setSubmitError(getApiErrorMessage(error, 'Impossible de relancer l’envoi.'));
    }
  };

  const confirmDeleteStory = async () => {
    if (!accessToken || !storyToDelete) return;
    const story = storyToDelete;
    const previousFeed = feed;
    const previousGroup = viewerGroup;
    setIsDeleting(true);
    setSubmitError('');
    const removeStory = (groups: StoryGroup[]) => groups.map((group) => ({
      ...group,
      stories: group.stories.filter((item) => item.id !== story.id),
    })).filter((group) => group.stories.length > 0);
    setFeed((current) => ({
      ...current,
      myStories: current.myStories.filter((item) => item.id !== story.id),
      recent: removeStory(current.recent),
      viewed: removeStory(current.viewed),
    }));
    setViewerGroup((current) => {
      if (!current) return null;
      const stories = current.stories.filter((item) => item.id !== story.id);
      return stories.length ? { ...current, stories } : null;
    });
    setStoryToDelete(null);
    try {
      if (story.uploadState) {
        cancelQueuedUpload(story.id);
        await removeStoryPublishOutbox(story.id);
        if (isOnline !== false && accessToken) {
          try {
            await storyApi.deleteUpload(story.id, accessToken);
          } catch (error) {
            console.warn('Le média de la story supprimée sera nettoyé par la tâche planifiée.', error);
          }
        }
      } else if (isOnline === false) {
        await queueStoryDeletion(story.id);
      } else {
        await storyApi.delete(story.id, accessToken);
        await removeCachedMedia([`story:${story.id}`, story.id, `story-thumb:${story.id}`]);
      }
      if (isOnline === false) {
        setToast('Suppression en attente de connexion');
        setTimeout(() => setToast(''), 2400);
      } else {
        await refresh().catch((error: unknown) => console.warn('La story est supprimée, mais le fil n’a pas pu être actualisé.', error));
      }
    } catch (error) {
      setFeed(previousFeed);
      setViewerGroup(previousGroup);
      setStoryToDelete(story);
      setSubmitError(getApiErrorMessage(error, 'Impossible de supprimer cette story.'));
    } finally {
      setIsDeleting(false);
    }
  };

  const openPrivacy = async () => {
    if (!accessToken) return;
    setPrivacyError('');
    try {
      const [current, availableContacts] = await Promise.all([
        storyApi.getPrivacy(accessToken),
        storyApi.listContacts(accessToken),
      ]);
      setPrivacyMode(current.mode);
      setSelectedContactIds(current.members.map((member) => member.id));
      setContacts(availableContacts);
      setPrivacyVisible(true);
    } catch (error) {
      setPrivacyError(getApiErrorMessage(error, 'Impossible de charger la confidentialité.'));
    }
  };

  const savePrivacy = async () => {
    if (!accessToken) return;
    setPrivacyError('');
    try {
      await storyApi.updatePrivacy({
        mode: privacyMode,
        memberIds: privacyMode === 'contacts' ? [] : selectedContactIds,
      }, accessToken);
      setPrivacyVisible(false);
      setToast('Confidentialité mise à jour');
      setTimeout(() => setToast(''), 2200);
    } catch (error) {
      setPrivacyError(getApiErrorMessage(error, 'Impossible d’enregistrer la confidentialité.'));
    }
  };

  const toggleContact = (contactId: string) => {
    setSelectedContactIds((current) => current.includes(contactId)
      ? current.filter((id) => id !== contactId)
      : [...current, contactId]);
  };

  const mediaType = selectedMedia?.contentType.startsWith('video/') ? 'video' : 'photo';
  const storyToPreview: Story = {
    id: 'preview',
    userId: user?.id ?? '',
    displayName: user?.displayName ?? 'Moi',
    isVerified: user?.isVerified ?? false,
    avatarUrl: user?.avatarUrl ?? null,
    type: textMode ? 'text' : mediaType,
    text: textMode ? text : null,
    caption: caption || null,
    mediaUrl: selectedMedia?.uri ?? null,
    thumbnailUrl: null,
    mediaSize: selectedMedia?.size || null,
    width: selectedMedia?.width || null,
    height: selectedMedia?.height || null,
    thumbnailSize: null,
    backgroundColor: textMode ? backgroundColor : null,
    pattern: textMode ? pattern : null,
    font: textMode ? font : null,
    durationSeconds: selectedMedia?.durationSeconds ?? null,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    viewed: false,
    viewCount: 0,
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}>
      <Header
        title="Stories"
        rightAction={{ label: 'Confidentialité des stories', icon: 'more', onPress: () => void openPrivacy() }}
      />
      <View style={{ flex: 1, width: contentWidth, alignSelf: 'center' }}>
        {isOnline === false || isSyncing ? (
          <Animated.View
            accessibilityRole="text"
            accessibilityLiveRegion="polite"
            entering={FadeInDown.duration(180)}
            style={{
              marginHorizontal: spacing.lg,
              marginTop: spacing.sm,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
              borderRadius: radii.md,
              backgroundColor: colors.raised,
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.sm,
            }}
          >
            {isSyncing ? <ActivityIndicator size="small" color={colors.primary} /> : <AppIcon name="warning" size={16} color={colors.mutedText} />}
            <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
              {isSyncing ? 'Mise à jour…' : 'Hors connexion'}
            </Text>
          </Animated.View>
        ) : null}
        {loading ? (
          <View style={{ padding: spacing.lg, gap: spacing.md }}>
            {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} height={72} />)}
          </View>
        ) : loadError && !feed.myStories.length && !feed.recent.length && !feed.viewed.length ? (
          <View style={{ flex: 1, justifyContent: 'center' }}>
            <EmptyState
              title={isOnline === false ? 'Aucune story hors ligne' : 'Stories indisponibles'}
              description={isOnline === false
                ? 'Les stories apparaîtront ici après leur premier chargement avec une connexion.'
                : loadError}
              icon={isOnline === false ? 'sparkles' : 'warning'}
            />
            <View style={{ padding: spacing.lg }}><Button label="Réessayer" onPress={() => void refresh()} loading={refreshing} /></View>
          </View>
        ) : (
          <ScrollView
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh(true)} tintColor={colors.primary} />}
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, spacing.xl) }}
          >
            {loadError ? (
              <Text accessibilityRole="text" style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm, color: colors.mutedText, fontSize: typography.caption }}>
                Les stories enregistrées restent affichées, mais leur copie locale n’a pas pu être actualisée.
              </Text>
            ) : null}
            <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.md }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={feed.myStories.length ? 'Ouvrir ma story' : 'Ajouter à ma story'}
                disabled={false}
                onPress={() => mineGroup ? openViewer(mineGroup) : setComposerVisible(true)}
                style={{ alignItems: 'center', gap: spacing.xs }}
              >
                <View>
                  <Avatar
                    name={user?.displayName ?? 'Ma story'}
                    initials={initials(user?.displayName ?? '+')}
                    source={user?.avatarUrl ? { uri: user.avatarUrl } : undefined}
                    size={52}
                  />
                  {feed.myStories.length === 0 ? (
                    <View style={{ position: 'absolute', right: -2, bottom: -1, width: 22, height: 22, borderRadius: radii.pill, backgroundColor: colors.primary, borderColor: colors.background, borderWidth: 2, alignItems: 'center', justifyContent: 'center' }}>
                      <AppIcon name="add" size={16} color="#FFFFFF" />
                    </View>
                  ) : null}
                </View>
                <Text numberOfLines={1} style={{ maxWidth: 80, color: colors.text, fontSize: typography.caption }}>Ma story</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="Créer une story" onPress={() => setComposerVisible(true)} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
                  <AppIcon name="add" size={18} color={colors.primary} />
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold' }}>Créer</Text>
                </View>
              </Pressable>
            </View>
            {isOnline === false ? (
              <Text style={{ paddingHorizontal: spacing.lg, color: colors.mutedText, fontSize: typography.caption }}>
                Les médias publiés hors ligne seront envoyés dès le retour de la connexion.
              </Text>
            ) : null}
            {feed.myStories.length > 0 ? (
              <Pressable accessibilityRole="button" accessibilityLabel={`Voir ma story, ${feed.myStories.length} stories`} onPress={() => mineGroup && openViewer(mineGroup)} style={({ pressed }) => ({ minHeight: 68, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, gap: spacing.md, opacity: pressed ? 0.8 : 1 })}>
                <StoryRing count={feed.myStories.length} seen>
                  <Avatar name={user?.displayName ?? 'Moi'} initials={initials(user?.displayName ?? 'M')} source={user?.avatarUrl ? { uri: user.avatarUrl } : undefined} size={48} />
                </StoryRing>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>Ma story</Text>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{feed.myStories.length} story(s) · {feed.myStories.reduce((sum, story) => sum + story.viewCount, 0)} vues</Text>
                </View>
                <AppIcon name="chevronRight" size={18} color={colors.mutedText} />
              </Pressable>
            ) : null}
            {feed.myStories.filter((story) => story.uploadState).map((story) => (
              <View key={`upload:${story.id}`} style={{ marginHorizontal: spacing.lg, marginBottom: spacing.sm, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface, gap: spacing.sm }}>
                <Text accessibilityRole={story.uploadState === 'failed' ? 'alert' : 'text'} style={{ color: story.uploadState === 'failed' ? colors.danger : colors.mutedText, fontSize: typography.caption }}>
                  {story.uploadState === 'failed'
                    ? 'Échec de l’envoi'
                    : story.uploadState === 'queued'
                      ? 'En attente de connexion'
                      : `Envoi de la story… ${story.uploadProgress ?? 0}%`}
                </Text>
                {story.uploadState !== 'failed' ? (
                  <View accessibilityLabel={`Envoi ${story.uploadProgress ?? 0}%`} accessibilityRole="progressbar" style={{ height: 5, overflow: 'hidden', borderRadius: radii.pill, backgroundColor: colors.raised }}>
                    <View style={{ width: `${story.uploadProgress ?? 0}%`, height: '100%', backgroundColor: colors.primary }} />
                  </View>
                ) : null}
                <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.md }}>
                  {story.uploadState === 'failed' ? (
                    <Pressable accessibilityRole="button" onPress={() => void retryPendingStory(story)} style={{ minHeight: 40, justifyContent: 'center' }}>
                      <Text style={{ color: colors.primary }}>Réessayer</Text>
                    </Pressable>
                  ) : null}
                  <Pressable accessibilityRole="button" onPress={() => deleteStory(story)} style={{ minHeight: 40, justifyContent: 'center' }}>
                    <Text style={{ color: colors.danger }}>Supprimer</Text>
                  </Pressable>
                </View>
              </View>
            ))}

            {feed.recent.length ? (
              <>
                <Text style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.xl, paddingBottom: spacing.sm, color: colors.mutedText, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption, letterSpacing: 0.7 }}>
                  RÉCENTES
                </Text>
                {feed.recent.map((group, index) => (
                  <Animated.View key={group.id} entering={FadeInDown.delay(index * 24).duration(180)}>
                    <StoryContactRow group={group} seen={false} onPress={() => openViewer(group)} />
                  </Animated.View>
                ))}
              </>
            ) : null}
            {feed.viewed.length ? (
              <>
                <Text style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.xl, paddingBottom: spacing.sm, color: colors.mutedText, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption, letterSpacing: 0.7 }}>
                  DÉJÀ VUES
                </Text>
                {feed.viewed.map((group) => (
                  <StoryContactRow key={group.id} group={group} seen onPress={() => openViewer(group)} />
                ))}
              </>
            ) : null}
            {!feed.myStories.length && !feed.recent.length && !feed.viewed.length ? (
              <View style={{ minHeight: 360 }}>
                <EmptyState
                  title={isOnline === false ? 'Aucune story hors ligne' : 'Aucune story pour le moment'}
                  description={isOnline === false
                    ? 'Connecte-toi une première fois pour enregistrer les stories sur cet appareil.'
                    : 'Partage une photo, une courte vidéo ou un message décoré. Les stories disparaissent après 24 heures.'}
                  icon="sparkles"
                />
                <View style={{ paddingHorizontal: spacing.lg }}><Button label="Créer ma première story" disabled={isOnline === false} onPress={() => setComposerVisible(true)} /></View>
              </View>
            ) : null}
            <Text
              accessibilityRole="text"
              style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.xl, paddingBottom: spacing.md, color: colors.mutedText, fontSize: typography.caption, textAlign: 'center' }}
            >
              {syncUnavailable
                ? `Mise à jour différée · ${storyLastUpdatedLabel(lastStorySyncAt)}`
                : storyLastUpdatedLabel(lastStorySyncAt)}
            </Text>
          </ScrollView>
        )}
      </View>

      <BottomSheet visible={composerVisible && !previewing} title="Nouvelle story" onClose={closeComposer}>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Button label="Photo" variant={textMode ? 'outline' : 'primary'} onPress={() => { setTextMode(false); void pickMedia('photo'); }} />
          <Button label="Vidéo" variant="outline" onPress={() => { setTextMode(false); void pickMedia('video'); }} />
          <Button label="Texte" variant={textMode ? 'primary' : 'outline'} onPress={() => { setTextMode(true); setSelectedMedia(null); }} />
        </View>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Button label="Caméra photo" variant="outline" onPress={() => void openCamera('photo')} />
          <Button label="Caméra vidéo" variant="outline" onPress={() => void openCamera('video')} />
        </View>
        {textMode ? (
          <>
            <TextInput
              accessibilityLabel="Texte de la story"
              placeholder="Écris quelque chose…"
              placeholderTextColor="#FFFFFF99"
              value={text}
              onChangeText={setText}
              maxLength={700}
              multiline
              style={{ minHeight: 148, borderRadius: radii.lg, padding: spacing.lg, color: '#FFFFFF', textAlign: 'center', textAlignVertical: 'center', backgroundColor, fontSize: 24, fontFamily: font === 'serif' ? 'Georgia' : 'Inter_600SemiBold' }}
            />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: spacing.sm }}>
              {STORY_COLORS.map((color) => (
                <Pressable key={color} accessibilityRole="button" accessibilityLabel={`Fond ${color}`} accessibilityState={{ selected: backgroundColor === color }} onPress={() => setBackgroundColor(color)} style={{ width: 36, height: 36, borderRadius: radii.pill, backgroundColor: color, borderWidth: backgroundColor === color ? 3 : 1, borderColor: backgroundColor === color ? palette.gold : colors.border }} />
              ))}
            </ScrollView>
            <View style={{ flexDirection: 'row', gap: spacing.sm }}>
              {(['sans', 'serif', 'rounded'] as const).map((choice) => (
                <Pressable key={choice} accessibilityRole="radio" accessibilityLabel={`Police ${choice}`} accessibilityState={{ checked: font === choice }} onPress={() => setFont(choice)} style={{ flex: 1, minHeight: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radii.md, borderWidth: 1, borderColor: font === choice ? colors.primary : colors.border }}>
                  <Text style={{ color: colors.text, fontFamily: choice === 'serif' ? 'Georgia' : 'Inter_600SemiBold' }}>{choice === 'rounded' ? 'Aa' : choice === 'serif' ? 'Serif' : 'Sans'}</Text>
                </Pressable>
              ))}
              <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: pattern === 'adinkra' }} onPress={() => setPattern((current) => current === 'none' ? 'adinkra' : 'none')} style={{ flex: 1, minHeight: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radii.md, borderWidth: 1, borderColor: pattern === 'adinkra' ? colors.primary : colors.border }}>
                <Text style={{ color: colors.text }}>Adinkra ✺</Text>
              </Pressable>
            </View>
          </>
        ) : selectedMedia ? (
          <View style={{ height: 210, borderRadius: radii.lg, overflow: 'hidden', backgroundColor: '#09130D' }}>
            {selectedMedia.type === 'photo'
              ? <Image source={{ uri: selectedMedia.uri }} resizeMode="contain" style={{ width: '100%', height: '100%' }} />
              : <StoryVideo id={selectedMedia.uri} uri={selectedMedia.uri} cache={false} />}
            <Pressable accessibilityRole="button" accessibilityLabel="Retirer le média" onPress={() => setSelectedMedia(null)} style={{ position: 'absolute', right: spacing.sm, top: spacing.sm, width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: '#00000088', borderRadius: radii.pill }}>
              <AppIcon name="close" size={20} color="#FFFFFF" />
            </Pressable>
            {selectedMedia.type === 'video' ? <Text style={{ position: 'absolute', bottom: spacing.sm, right: spacing.sm, color: '#FFFFFF' }}>{selectedMedia.durationSeconds}s</Text> : null}
          </View>
        ) : (
          <Text style={{ color: colors.mutedText, textAlign: 'center' }}>Choisis une photo, une vidéo de 30 secondes maximum, ou crée une story texte.</Text>
        )}
        <Input label="Légende (facultative)" value={caption} onChangeText={setCaption} maxLength={300} />
        {submitError ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{submitError}</Text> : null}
        {publishing && selectedMedia ? (
          <View accessibilityLabel={`Envoi ${uploadProgress}%`} accessibilityRole="progressbar" style={{ height: 6, overflow: 'hidden', borderRadius: radii.pill, backgroundColor: colors.raised }}>
            <View style={{ width: `${uploadProgress}%`, height: '100%', backgroundColor: colors.primary }} />
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Button label="Aperçu" variant="outline" disabled={publishing || (!textMode && !selectedMedia) || (textMode && !text.trim())} onPress={() => setPreviewing(true)} />
          <Button label="Publier" loading={publishing} disabled={publishing || (!textMode && !selectedMedia) || (textMode && !text.trim())} onPress={() => void publish()} />
        </View>
      </BottomSheet>

      {previewing ? (
        <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={() => setPreviewing(false)}>
          <View style={{ flex: 1, backgroundColor: '#08120C', paddingTop: insets.top, paddingBottom: insets.bottom }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, minHeight: 52 }}>
              <AppIconButton name="back" label="Retour à la modification" onPress={() => setPreviewing(false)} color="#FFFFFF" />
              <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_600SemiBold' }}>Aperçu de la story</Text>
              <AppIconButton name="close" label="Fermer l’aperçu" onPress={() => { setPreviewing(false); closeComposer(); }} color="#FFFFFF" />
            </View>
            <View style={{ flex: 1, justifyContent: 'center', margin: spacing.md, borderRadius: radii.lg, overflow: 'hidden' }}>
              <StoryContent story={storyToPreview} />
              {caption ? <Text style={{ position: 'absolute', bottom: spacing.lg, left: spacing.md, right: spacing.md, color: '#FFFFFF', textAlign: 'center' }}>{caption}</Text> : null}
            </View>
            {submitError ? <Text accessibilityRole="alert" style={{ color: '#FFD5D2', padding: spacing.md, textAlign: 'center' }}>{submitError}</Text> : null}
            <View style={{ padding: spacing.lg }}><Button label="Publier la story" loading={publishing} onPress={() => void publish()} /></View>
          </View>
        </Modal>
      ) : null}

      {cameraMode ? <CameraCapture mode={cameraMode} onClose={() => setCameraMode(null)} onCaptured={acceptCameraMedia} /> : null}
      {viewerGroup ? (
        <StoryViewer
          key={`${viewerGroup.id}-${viewerGroup.stories[viewerIndex]?.id ?? 'empty'}`}
          group={viewerGroup}
          initialIndex={viewerIndex}
          isMine={viewerGroup.id === user?.id}
          isOnline={isOnline}
          onClose={() => { setViewerGroup(null); void refresh(true); }}
          onViewed={markViewed}
          onDelete={deleteStory}
          onReply={sendStoryReply}
          onViews={(story) => void showViews(story)}
          onGroupChange={changeViewerGroup}
        />
      ) : null}
      <BottomSheet visible={privacyVisible} title="Confidentialité des stories" onClose={() => setPrivacyVisible(false)}>
        {([
          ['contacts', 'Mes contacts', 'Les personnes avec une discussion directe'],
          ['except', 'Mes contacts sauf…', 'Exclus certains contacts'],
          ['selected', 'Partager uniquement avec…', 'Choisis les personnes autorisées'],
        ] as const).map(([mode, title, description]) => (
          <Pressable key={mode} accessibilityRole="radio" accessibilityState={{ checked: privacyMode === mode }} onPress={() => setPrivacyMode(mode)} style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 48 }}>
            <AppIcon name={privacyMode === mode ? 'checkCircle' : 'status'} size={18} color={privacyMode === mode ? colors.primary : colors.mutedText} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}>{title}</Text>
              <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{description}</Text>
            </View>
          </Pressable>
        ))}
        {privacyMode !== 'contacts' ? (
          <ScrollView style={{ maxHeight: 220 }}>
            {contacts.map((contact) => (
              <Pressable key={contact.id} accessibilityRole="checkbox" accessibilityState={{ checked: selectedContactIds.includes(contact.id) }} onPress={() => toggleContact(contact.id)} style={{ minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
                <Avatar name={contact.displayName} initials={initials(contact.displayName)} source={contact.avatarUrl ? { uri: contact.avatarUrl } : undefined} size={38} />
                <Username name={contact.displayName} isVerified={contact.isVerified} style={{ flex: 1 }} textStyle={{ color: colors.text }} />
                <AppIcon name={selectedContactIds.includes(contact.id) ? 'checkCircle' : 'status'} size={18} color={selectedContactIds.includes(contact.id) ? colors.primary : colors.mutedText} />
              </Pressable>
            ))}
            {contacts.length === 0 ? <Text style={{ color: colors.mutedText }}>Ajoute d’abord une discussion directe pour sélectionner des contacts.</Text> : null}
          </ScrollView>
        ) : null}
        {privacyError ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{privacyError}</Text> : null}
        <Button label="Enregistrer" onPress={() => void savePrivacy()} disabled={privacyMode === 'selected' && selectedContactIds.length === 0} />
      </BottomSheet>
      <BottomSheet visible={viewsVisible} title={`Vues de « ${storyForViews?.text ?? storyForViews?.caption ?? 'Story'} »`} onClose={() => setViewsVisible(false)}>
        {viewsError ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{viewsError}</Text> : null}
        {!viewsError && viewers.length === 0 ? <Text style={{ color: colors.mutedText }}>Personne n’a encore vu cette story.</Text> : null}
        <ScrollView style={{ maxHeight: 320 }}>
          {viewers.map((viewer) => (
            <View key={viewer.id} style={{ minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
              <Avatar name={viewer.displayName ?? 'Contact'} initials={initials(viewer.displayName ?? '?')} source={viewer.avatarUrl ? { uri: viewer.avatarUrl } : undefined} size={38} />
              <Username name={viewer.displayName ?? 'Contact'} isVerified={viewer.isVerified} style={{ flex: 1 }} textStyle={{ color: colors.text }} />
              <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{viewer.viewedAt ? timeLabel(viewer.viewedAt) : ''}</Text>
            </View>
          ))}
        </ScrollView>
      </BottomSheet>
      <BottomSheet visible={Boolean(storyToDelete)} title="Supprimer cette story ?" onClose={() => setStoryToDelete(null)}>
        <Text style={{ color: colors.mutedText }}>Cette story sera retirée immédiatement pour tout le monde.</Text>
        {submitError ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{submitError}</Text> : null}
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Button label="Annuler" variant="outline" disabled={isDeleting} onPress={() => setStoryToDelete(null)} />
          <Button label="Supprimer" variant="danger" loading={isDeleting} onPress={() => void confirmDeleteStory()} />
        </View>
      </BottomSheet>
      <Toast message={toast} visible={Boolean(toast)} tone="success" />
      {isDeleting ? <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color={colors.primary} /></View> : null}
    </View>
  );
}

function StoryContactRow({ group, seen, onPress }: { group: StoryGroup; seen: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const latest = group.stories.at(-1);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Voir les ${group.stories.length} stories de ${group.displayName}`}
      onPress={onPress}
      style={({ pressed }) => ({ minHeight: 72, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, gap: spacing.md, backgroundColor: pressed ? colors.raised : 'transparent' })}
    >
      <StoryRing count={group.stories.length} seen={seen}>
        <Avatar name={group.displayName} initials={initials(group.displayName)} source={group.avatarUrl ? { uri: group.avatarUrl } : undefined} size={48} />
      </StoryRing>
      <View style={{ flex: 1 }}>
        <Username name={group.displayName} isVerified={group.isVerified} fontSize={typography.body} textStyle={{ color: colors.text, fontFamily: seen ? 'Inter_400Regular' : 'Inter_600SemiBold' }} />
        <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
          {latest ? timeLabel(latest.createdAt) : ''} · {group.stories.length} {group.stories.length === 1 ? 'story' : 'stories'}
        </Text>
      </View>
      <AppIcon name="chevronRight" size={18} color={colors.mutedText} />
    </Pressable>
  );
}
