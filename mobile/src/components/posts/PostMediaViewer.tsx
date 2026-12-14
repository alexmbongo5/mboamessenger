import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Modal,
  Platform,
  Pressable,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import type { Post, PostMedia } from '../../api/client';
import { cacheMedia, getCachedMedia, getPendingImagePlaybackUri, getPendingVideoPlaybackUri } from '../../data/localDatabase';
import { Avatar } from '../Avatar';
import { AppIcon } from '../AppIcon';
import { AppIconButton } from '../AppIconButton';
import { SharedVideo } from '../SharedVideo';
import { radii, spacing, typography } from '../../theme/tokens';
import { isSessionTerminated } from '../../store/sessionLifecycle';
import type { MediaOrigin } from './PostMediaCard';

type ViewerProps = {
  post: Post;
  media: PostMedia[];
  initialIndex: number;
  origin: MediaOrigin;
  mediaUris: Record<string, string>;
  isOnline: boolean;
  accessToken: string | null;
  initialVideoPositionSeconds?: number;
  onClose: () => void;
  onLike: () => void;
  onComments: () => void;
  onShare: () => void;
};

class ViewerErrorBoundary extends Component<{ onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isSessionTerminated()) return;
    console.warn('Post media viewer crashed.', error, info.componentStack);
  }
  render() {
    if (isSessionTerminated()) return null;
    if (!this.state.failed) return this.props.children;
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#000', gap: spacing.md }}>
        <Text accessibilityRole="alert" style={{ color: '#fff', textAlign: 'center' }}>Impossible d’afficher ce média.</Text>
        <Pressable accessibilityRole="button" onPress={() => { this.setState({ failed: false }); this.props.onRetry(); }} style={{ minHeight: 48, justifyContent: 'center' }}>
          <Text style={{ color: '#fff', textDecorationLine: 'underline' }}>Réessayer</Text>
        </Pressable>
      </View>
    );
  }
}

export function PostMediaViewer(props: ViewerProps) {
  return (
    <ViewerErrorBoundary onRetry={() => {}}>
      <PostMediaViewerContent {...props} />
    </ViewerErrorBoundary>
  );
}

function PostMediaViewerContent({
  post,
  media,
  initialIndex,
  origin,
  mediaUris,
  isOnline,
  accessToken,
  initialVideoPositionSeconds,
  onClose,
  onLike,
  onComments,
  onShare,
}: ViewerProps) {
  const { t } = useTranslation('posts');
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [index, setIndex] = useState(initialIndex);
  const [source, setSource] = useState<string | null>(null);
  const [poster, setPoster] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const hideControlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const heroScaleX = useSharedValue(origin.width / windowWidth);
  const heroScaleY = useSharedValue(origin.height / windowHeight);
  const heroX = useSharedValue(origin.x + origin.width / 2 - windowWidth / 2);
  const heroY = useSharedValue(origin.y + origin.height / 2 - windowHeight / 2);
  const backgroundOpacity = useSharedValue(0);
  const closing = useRef(false);
  const item = media[index];

  useEffect(() => {
    heroScaleX.value = origin.width / windowWidth;
    heroScaleY.value = origin.height / windowHeight;
    heroX.value = origin.x + origin.width / 2 - windowWidth / 2;
    heroY.value = origin.y + origin.height / 2 - windowHeight / 2;
    heroScaleX.value = withTiming(1, { duration: 260 });
    heroScaleY.value = withTiming(1, { duration: 260 });
    heroX.value = withTiming(0, { duration: 260 });
    heroY.value = withTiming(0, { duration: 260 });
    backgroundOpacity.value = withTiming(1, { duration: 220 });
  }, [origin, windowHeight, windowWidth]);

  const close = () => {
    if (closing.current) return;
    closing.current = true;
    heroScaleX.value = withTiming(origin.width / windowWidth, { duration: 220 });
    heroScaleY.value = withTiming(origin.height / windowHeight, { duration: 220 });
    heroX.value = withTiming(origin.x + origin.width / 2 - windowWidth / 2, { duration: 220 });
    heroY.value = withTiming(origin.y + origin.height / 2 - windowHeight / 2, { duration: 220 });
    backgroundOpacity.value = withTiming(0, { duration: 180 });
    setTimeout(onClose, 230);
  };

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => subscription.remove();
  }, [origin, windowHeight, windowWidth]);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'ArrowRight') {
        setIndex((current) => Math.min(media.length - 1, current + 1));
      } else if (event.key === 'ArrowLeft') {
        setIndex((current) => Math.max(0, current - 1));
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [media.length, origin, windowHeight, windowWidth]);

  useEffect(() => {
    let active = true;
    setSource(null);
    setPoster(null);
    setError('');
    setLoading(true);
    scale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    if (!item) return;
    const key = `post:${post.id}:${item.id}`;
    void (async () => {
      if (item.url.startsWith('mboa-image:') || item.url.startsWith('mboa-video:')) {
        if (item.type === 'image') return getPendingImagePlaybackUri(item.url);
        const [video, thumb] = await Promise.all([
          getPendingVideoPlaybackUri(item.url),
          item.thumbnailUrl?.startsWith('mboa-image:') ? getPendingImagePlaybackUri(item.thumbnailUrl) : Promise.resolve(undefined),
        ]);
        if (active && thumb) setPoster(thumb);
        return video;
      }
      const cached = await getCachedMedia(key);
      if (cached) {
        if (item.type === 'video') {
          const thumb = await getCachedMedia(`${key}:thumb`);
          if (active && thumb) setPoster(thumb.uri);
        }
        return cached.uri;
      }
      if (!isOnline) throw new Error(t('mediaUnavailable'));
      if (!accessToken) throw new Error(t('mediaUnavailable'));
      const downloaded = await cacheMedia(key, item.url, `${item.id}.${item.type === 'video' ? 'mp4' : 'jpg'}`);
      if (item.type === 'video' && item.thumbnailUrl) {
        const thumb = await cacheMedia(`${key}:thumb`, item.thumbnailUrl, `${item.id}-thumb.jpg`).catch(() => null);
        if (active && thumb) setPoster(thumb.uri);
      }
      return downloaded.uri;
    })().then((uri) => {
      if (active) setSource(uri);
    }).catch((reason) => {
      if (active) setError(reason instanceof Error ? reason.message : t('mediaUnavailable'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [accessToken, index, isOnline, item?.id, retry]);

  const navigate = (direction: number) => {
    setIndex((current) => Math.max(0, Math.min(media.length - 1, current + direction)));
  };

  const gestures = Gesture.Simultaneous(
    Gesture.Pan().onUpdate((event) => {
      if (scale.value > 1.05) {
        translateX.value = event.translationX;
        translateY.value = event.translationY;
      } else {
        translateY.value = event.translationY;
      }
    }).onEnd((event) => {
      if (scale.value <= 1.05) {
        if (event.translationY > 110) runOnJS(close)();
        else if (Math.abs(event.translationX) > 75) runOnJS(navigate)(event.translationX < 0 ? 1 : -1);
      }
      translateY.value = withSpring(0);
      if (scale.value <= 1.05) translateX.value = withSpring(0);
    }),
    Gesture.Pinch().onUpdate((event) => {
      scale.value = Math.max(1, Math.min(4, event.scale));
    }).onEnd(() => {
      if (scale.value < 1.05) {
        scale.value = withSpring(1);
        translateX.value = withSpring(0);
        translateY.value = withSpring(0);
      }
    }),
    Gesture.Tap().numberOfTaps(2).onEnd(() => {
      scale.value = withSpring(scale.value > 1.05 ? 1 : 2);
      if (scale.value === 1) {
        translateX.value = withSpring(0);
        translateY.value = withSpring(0);
      }
    }),
  );

  const heroStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: heroX.value },
      { translateY: heroY.value },
      { scaleX: heroScaleX.value },
      { scaleY: heroScaleY.value },
    ],
  }));
  const rootStyle = useAnimatedStyle(() => ({
    backgroundColor: `rgba(0, 0, 0, ${backgroundOpacity.value})`,
  }));
  const imageStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  const showControls = () => {
    setControlsVisible(true);
    if (hideControlsTimer.current) clearTimeout(hideControlsTimer.current);
    hideControlsTimer.current = setTimeout(() => setControlsVisible(false), 3500);
  };

  useEffect(() => () => {
    if (hideControlsTimer.current) clearTimeout(hideControlsTimer.current);
  }, []);

  if (!item) return null;
  return (
    <Modal visible transparent animationType="none" presentationStyle="fullScreen" onRequestClose={close}>
      <Animated.View style={[{ flex: 1 }, rootStyle]}>
        <Animated.View style={[{ flex: 1 }, heroStyle]}>
          <View style={{ flex: 1, justifyContent: 'space-between' }}>
            {controlsVisible ? (
              <View style={{ position: 'absolute', left: 0, right: 0, top: insets.top + spacing.sm, zIndex: 10, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md }}>
                <AppIconButton name="close" label={t('close')} onPress={close} color="#FFFFFF" containerStyle={{ backgroundColor: '#00000066' }} />
                <View style={{ flex: 1 }} />
                {media.length > 1 ? <Text style={{ color: '#FFFFFF', fontSize: typography.secondary }}>{index + 1} / {media.length}</Text> : null}
              </View>
            ) : null}

            <Pressable onPress={item.type === 'video' ? showControls : undefined} style={{ flex: 1 }}>
              <GestureDetector gesture={gestures}>
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                  {loading ? (
                    <ActivityIndicator size="large" color="#FFFFFF" />
                  ) : source ? (
                    item.type === 'image' ? (
                      <Animated.Image
                        source={{ uri: source }}
                        resizeMode="contain"
                        accessibilityLabel={post.caption ?? post.body ?? t('title')}
                        style={[{ width: '100%', height: '100%' }, imageStyle]}
                      />
                    ) : (
                      <SharedVideo
                        uri={source}
                        posterUri={poster ?? undefined}
                        active
                        preloadMetadata
                        autoPlay
                        playbackBehavior="standard"
                        muted={false}
                        loop={false}
                        controls={controlsVisible}
                        contentFit="contain"
                        aspectRatio={item.width / item.height}
                        style={{ width: '100%', height: '100%' }}
                        initialPositionSeconds={initialVideoPositionSeconds}
                      />
                    )
                  ) : (
                    <View accessibilityRole="alert" style={{ alignItems: 'center', gap: spacing.md, padding: spacing.lg }}>
                      <Text style={{ color: '#FFFFFF', textAlign: 'center' }}>{error || t('mediaUnavailable')}</Text>
                      <Pressable accessibilityRole="button" onPress={() => setRetry((value) => value + 1)} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.md }}>
                        <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>{t('retry')}</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              </GestureDetector>
            </Pressable>

            {controlsVisible ? (
              <View style={{ paddingHorizontal: spacing.lg, paddingBottom: Math.max(insets.bottom, spacing.lg), gap: spacing.sm }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                  <Avatar name={post.displayName} initials={post.displayName.slice(0, 1)} size={40} source={post.avatarUrl ? { uri: post.avatarUrl } : undefined} />
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={{ color: '#FFFFFF', fontFamily: 'Inter_700Bold' }}>{post.displayName}</Text>
                    {post.caption ? <Text numberOfLines={2} style={{ color: '#FFFFFFCC', fontSize: typography.caption }}>{post.caption}</Text> : null}
                  </View>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around' }}>
                  <Pressable accessibilityRole="button" accessibilityLabel={post.isLiked ? t('unlike') : t('like')} onPress={onLike} style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 2 }}>
                    <AppIcon name={post.isLiked ? 'heartFilled' : 'heart'} size={20} color={post.isLiked ? '#FF6B6B' : '#FFFFFF'} />
                    <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{post.likeCount}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={`${t('comment')}, ${post.commentCount}`} onPress={onComments} style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 2 }}>
                    <AppIcon name="chat" size={20} color="#FFFFFF" />
                    <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{post.commentCount}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t('share')} onPress={onShare} style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 2 }}>
                    <AppIcon name="share" size={20} color="#FFFFFF" />
                    <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{t('share')}</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </View>
        </Animated.View>
      </Animated.View>
    </Modal>
  );
}
