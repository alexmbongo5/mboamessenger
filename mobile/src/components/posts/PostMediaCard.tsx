import { memo, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { useTranslation } from 'react-i18next';
import type { PostMedia } from '../../api/client';
import { getPostMediaLayout, shouldCropPostMedia } from '../../lib/posts/mediaLayout';
import { radii, spacing, typography } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { AppIcon } from '../AppIcon';
import { SharedVideo } from '../SharedVideo';

export type MediaOrigin = { x: number; y: number; width: number; height: number };

type Props = {
  postId: string;
  media: PostMedia[];
  mediaUris: Record<string, string>;
  activeVideoId: string | null;
  authorName: string;
  authorAvatarUrl: string | null;
  caption: string | null;
  body: string | null;
  likeCount: number;
  commentCount: number;
  isLiked: boolean;
  onOpen: (mediaIndex: number, origin: MediaOrigin, videoPositionSeconds?: number) => void;
};

function formatDuration(seconds: number | null): string {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) return '';
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${minutes}:${remainder.toString().padStart(2, '0')}`;
}

export const PostMediaCard = memo(function PostMediaCard({
  postId,
  media,
  mediaUris,
  activeVideoId,
  authorName,
  authorAvatarUrl,
  caption,
  body,
  likeCount,
  commentCount,
  isLiked,
  onOpen,
}: Props) {
  const { colors } = useTheme();
  const { t } = useTranslation('posts');
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const containerWidth = Math.min(measuredWidth || windowWidth, 700);

  if (!media.length) return null;
  return (
    <View
      onLayout={({ nativeEvent }) => {
        const nextWidth = Math.min(nativeEvent.layout.width, 700);
        if (nextWidth > 0) {
          setMeasuredWidth((current) => Math.abs(current - nextWidth) < 0.5 ? current : nextWidth);
        }
      }}
      style={{ width: '100%', gap: spacing.xs }}
    >
      {media.map((item, index) => (
        <PostMediaItem
          key={item.id}
          postId={postId}
          item={item}
          mediaUris={mediaUris}
          active={activeVideoId === postId && index === 0}
          containerWidth={containerWidth}
          screenHeight={windowHeight}
          caption={caption}
          body={body}
          authorName={authorName}
          authorAvatarUrl={authorAvatarUrl}
          likeCount={likeCount}
          commentCount={commentCount}
          isLiked={isLiked}
          onOpen={(origin, position) => onOpen(index, origin, position)}
        />
      ))}
    </View>
  );
});

function PostMediaItem({
  postId,
  item,
  mediaUris,
  active,
  containerWidth,
  screenHeight,
  caption,
  body,
  onOpen,
}: {
  postId: string;
  item: PostMedia;
  mediaUris: Record<string, string>;
  active: boolean;
  containerWidth: number;
  screenHeight: number;
  caption: string | null;
  body: string | null;
  authorName: string;
  authorAvatarUrl: string | null;
  likeCount: number;
  commentCount: number;
  isLiked: boolean;
  onOpen: (origin: MediaOrigin, videoPositionSeconds?: number) => void;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation('posts');
  const ref = useRef<View>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [knownWidth, setKnownWidth] = useState(item.width);
  const [knownHeight, setKnownHeight] = useState(item.height);
  const [videoPosition, setVideoPosition] = useState(0);
  const key = `post:${postId}:${item.id}`;
  const uri = mediaUris[key] ?? (item.url.startsWith('mboa-image:') || item.url.startsWith('mboa-video:') ? '' : item.url);
  const thumbnailUri = mediaUris[`${key}:thumb`] ?? (item.thumbnailUrl?.startsWith('mboa-image:') ? '' : item.thumbnailUrl ?? '');
  const layout = getPostMediaLayout(knownWidth, knownHeight, containerWidth, screenHeight);
  const contentFit = shouldCropPostMedia(knownWidth, knownHeight) ? 'cover' : 'contain';

  useEffect(() => {
    setLoading(true);
    setFailed(false);
  }, [item.id, uri, retry]);

  const open = () => {
    ref.current?.measureInWindow((x, y, width, height) => {
      onOpen({ x, y, width, height }, item.type === 'video' ? videoPosition : undefined);
    });
  };

  return (
    <View
      ref={ref}
      style={{
        width: '100%',
        height: layout.height,
        maxHeight: screenHeight * 0.6,
        backgroundColor: colors.raised,
        overflow: 'hidden',
      }}
    >
      {item.type === 'image' ? (
        <>
          {uri ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={caption ?? body ?? t('title')}
              onPress={open}
              style={{ width: '100%', height: '100%' }}
            >
              <Image
                key={`${item.id}:${retry}`}
                source={{ uri }}
                style={{ width: '100%', height: '100%', opacity: loading || failed ? 0 : 1 }}
                contentFit={contentFit}
                contentPosition={knownHeight > knownWidth ? 'top center' : 'center'}
                cachePolicy="memory-disk"
                transition={120}
                onLoad={(event) => {
                  setLoading(false);
                  setFailed(false);
                  const source = event.source;
                  if (source.width > 0 && source.height > 0) {
                    setKnownWidth(source.width);
                    setKnownHeight(source.height);
                  }
                }}
                onLoadStart={() => setLoading(true)}
                onError={() => {
                  setLoading(false);
                  setFailed(true);
                }}
              />
            </Pressable>
          ) : null}
        </>
      ) : uri ? (
        <SharedVideo
          uri={uri}
          posterUri={thumbnailUri || undefined}
          active={active}
          preloadMetadata={!active}
          autoPlay={active}
          playbackBehavior="post"
          muted
          loop
          controls={false}
          aspectRatio={layout.ratio}
          contentFit={contentFit}
          style={{ height: layout.height }}
          onPress={open}
          onProgressChange={(progress) => setVideoPosition(progress)}
          onPositionChange={(position) => setVideoPosition(position)}
        />
      ) : (
        <Pressable onPress={open} accessibilityRole="button" accessibilityLabel={t('title')} style={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}>
          {thumbnailUri ? (
            <Image source={{ uri: thumbnailUri }} contentFit="cover" style={{ width: '100%', height: '100%' }} />
          ) : (
            <ActivityIndicator color={colors.primary} />
          )}
        </Pressable>
      )}
      {item.type === 'video' ? (
        <View pointerEvents="none" style={{ position: 'absolute', left: spacing.md, bottom: spacing.md, minHeight: 24, paddingHorizontal: 8, borderRadius: radii.pill, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#FFFFFF', fontSize: typography.caption }}>{formatDuration(item.durationSeconds)}</Text>
        </View>
      ) : null}
      {loading && item.type === 'image' ? (
        <View pointerEvents="none" style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : null}
      {failed ? (
        <View accessibilityRole="alert" style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, backgroundColor: colors.raised }}>
          <Text style={{ color: colors.text }}>{t('mediaUnavailable')}</Text>
          <Pressable accessibilityRole="button" onPress={() => { setFailed(false); setLoading(true); setRetry((value) => value + 1); }} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.md }}>
            <Text style={{ color: colors.primary, textDecorationLine: 'underline' }}>{t('retry')}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
