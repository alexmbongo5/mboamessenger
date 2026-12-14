import * as Crypto from 'expo-crypto';
import * as ImagePicker from 'expo-image-picker';
import * as Clipboard from 'expo-clipboard';
import { getThumbnailAsync } from 'expo-video-thumbnails';
import { Image } from 'expo-image';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  Share as ReactNativeShare,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withSpring } from 'react-native-reanimated';
import {
  postsApi,
  storyApi,
  conversationApi,
  getApiErrorMessage,
  type Conversation,
  type Post,
  type PostComment,
} from '../../api/client';
import { SharedVideo } from '../SharedVideo';
import {
  cacheMedia,
  enqueuePostOperation,
  getCachedMedia,
  getCachedPostComments,
  getCachedPosts,
  getPostOutbox,
  getPendingImagePlaybackUri,
  getPendingVideoPlaybackUri,
  persistPendingImage,
  persistPendingVideo,
  removeCachedMedia,
  removeCachedPostsByAuthor,
  retainCachedPosts,
  removePendingImage,
  removePendingVideo,
  removePostOutboxItem,
  removePostOutboxForPosts,
  saveCachedPost,
  saveCachedPostComments,
  saveStoryPublishOutbox,
  subscribeLocalChanges,
  type PostOutboxItem,
} from '../../data/localDatabase';
import { wakeSync } from '../../data/syncService';
import { useAuthStore } from '../../store/auth';
import { useSyncStore } from '../../store/sync';
import { useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/tokens';
import { ChatKeyboardStickyView } from '../ChatScreenLayout';
import { Avatar } from '../Avatar';
import { Button } from '../Button';
import { EmptyState } from '../EmptyState';
import { Header } from '../Header';
import { Username } from '../Username';
import { AppIcon } from '../AppIcon';
import { realtimeSocketManager } from '../../realtime/socketManager';
import { formatRelativePostDate } from './relativeDate';
import { useDateTimeRefresh } from '../../lib/useDateTimeRefresh';
import type { Story } from '../../api/storySyncSchemas';
import { PostMediaCard, type MediaOrigin } from './PostMediaCard';
import { PostMediaViewer } from './PostMediaViewer';

type DraftMedia = NonNullable<PostOutboxItem['media']>;
type FeedPost = Post & { pending?: boolean; uploadFailed?: boolean; uploadError?: string };

function videoMimeType(fileName: string | null | undefined, type: string | null | undefined): string {
  if (type?.includes('webm')) return 'video/webm';
  if (type?.includes('quicktime') || fileName?.toLowerCase().endsWith('.mov')) return 'video/quicktime';
  return 'video/mp4';
}

async function createVideoThumbnail(uri: string): Promise<{ uri: string; width: number; height: number }> {
  if (Platform.OS !== 'web') return getThumbnailAsync(uri, { time: 0, quality: 0.75 });
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'metadata';
  video.src = uri;
  await new Promise<void>((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error('Impossible de créer la miniature vidéo.'));
  });
  const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Impossible de créer la miniature vidéo.');
  context.drawImage(video, 0, 0, width, height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Impossible d’encoder la miniature vidéo.')), 'image/jpeg', 0.75);
  });
  video.removeAttribute('src');
  video.load();
  return { uri: URL.createObjectURL(blob), width, height };
}

export function PostScreen() {
  useDateTimeRefresh();
  const { t, i18n } = useTranslation('posts');
  const { colors } = useTheme();
  const user = useAuthStore((state) => state.user);
  const accessToken = useAuthStore((state) => state.accessToken);
  const isOnline = useSyncStore((state) => state.isOnline);
  const lastSyncedAt = useSyncStore((state) => state.lastSyncedAt);
  const uploadingPostId = useSyncStore((state) => state.uploadingMessageId);
  const uploadProgress = useSyncStore((state) => state.uploadProgress);
  const { width } = useWindowDimensions();
  const listRef = useRef<FlashListRef<FeedPost>>(null);
  const [posts, setPosts] = useState<FeedPost[]>([]);
  const [outbox, setOutbox] = useState<PostOutboxItem[]>([]);
  const [mediaUris, setMediaUris] = useState<Record<string, string>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [createVisible, setCreateVisible] = useState(false);
  const [body, setBody] = useState('');
  const [caption, setCaption] = useState('');
  const [draftMedia, setDraftMedia] = useState<DraftMedia>();
  const [publishing, setPublishing] = useState(false);
  const [commentsPost, setCommentsPost] = useState<FeedPost | null>(null);
  const [comments, setComments] = useState<PostComment[]>([]);
  const [commentText, setCommentText] = useState('');
  const [likesPost, setLikesPost] = useState<FeedPost | null>(null);
  const [likedUsers, setLikedUsers] = useState<Array<{ id: string; displayName: string; username: string; avatarUrl: string | null; isVerified: boolean }>>([]);
  const [menuPost, setMenuPost] = useState<FeedPost | null>(null);
  const [sharePost, setSharePost] = useState<FeedPost | null>(null);
  const [shareMode, setShareMode] = useState<'menu' | 'conversation' | 'comment' | 'story'>('menu');
  const [shareComment, setShareComment] = useState('');
  const [sharingToStory, setSharingToStory] = useState(false);
  const [shareStoryError, setShareStoryError] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null);
  const [mediaViewer, setMediaViewer] = useState<{
    post: FeedPost;
    index: number;
    origin: MediaOrigin;
    videoPositionSeconds?: number;
  } | null>(null);

  const cachePostMedia = useCallback(async (items: Post[]) => {
    for (const post of items) {
      for (const media of post.media) {
        const key = `post:${post.id}:${media.id}`;
        if (media.type === 'video') {
          if (media.thumbnailUrl) {
            try {
              const cached = await cacheMedia(`${key}:thumb`, media.thumbnailUrl, `${media.id}-thumb.jpg`);
              setMediaUris((current) => ({ ...current, [`${key}:thumb`]: cached.uri }));
            } catch (reason) {
              console.warn('Post video thumbnail could not be cached.', reason);
            }
          }
          continue;
        }
        try {
          const cached = await cacheMedia(key, media.url, `${media.id}.jpg`);
          setMediaUris((current) => ({ ...current, [key]: cached.uri }));
        } catch (reason) {
          console.warn('Post media could not be cached.', reason);
        }
        if (media.thumbnailUrl) {
          try {
            const cached = await cacheMedia(`${key}:thumb`, media.thumbnailUrl, `${media.id}-thumb.jpg`);
            setMediaUris((current) => ({ ...current, [`${key}:thumb`]: cached.uri }));
          } catch (reason) {
            console.warn('Post video thumbnail could not be cached.', reason);
          }
        }
      }
    }
  }, []);

  const hydrateCachedMedia = useCallback(async (items: Post[]) => {
    const uris: Record<string, string> = {};
    for (const post of items) {
      for (const media of post.media) {
        const key = `post:${post.id}:${media.id}`;
        if (media.url.startsWith('mboa-image:') || media.url.startsWith('mboa-video:')) {
          try {
            const imageUri = await getPendingImagePlaybackUri(media.url);
            uris[key] = media.type === 'video'
              ? await getPendingVideoPlaybackUri(imageUri)
              : imageUri;
          } catch (reason) {
            console.warn('Pending post media could not be opened in the browser.', reason);
          }
        } else {
          const cached = await getCachedMedia(key);
          if (cached) uris[key] = cached.uri;
        }
        if (media.thumbnailUrl?.startsWith('mboa-image:')) {
          try {
            uris[`${key}:thumb`] = await getPendingImagePlaybackUri(media.thumbnailUrl);
          } catch (reason) {
            console.warn('Pending post thumbnail could not be opened in the browser.', reason);
          }
        } else {
          const thumbnail = await getCachedMedia(`${key}:thumb`);
          if (thumbnail) uris[`${key}:thumb`] = thumbnail.uri;
        }
      }
    }
    setMediaUris((current) => ({ ...current, ...uris }));
  }, []);

  const loadFeed = useCallback(async (cursor?: string, append = false) => {
    if (!user?.id) return;
    if (!accessToken || isOnline === false) {
      const cached = await getCachedPosts(user.id);
      const pending = await getPostOutbox(user.id);
      const pendingDeletes = new Set(pending.filter((item) => item.kind === 'delete').map((item) => item.postId));
      setOutbox(pending);
      setPosts(cached.filter((post) => !pendingDeletes.has(post.id)).map((post) => {
        const failedItem = pending.find((item) => item.id === post.id);
        return {
          ...post,
          pending: Boolean(failedItem),
          uploadFailed: Boolean(failedItem?.lastError),
          uploadError: failedItem?.lastError || undefined,
        };
      }));
      await hydrateCachedMedia(cached);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      const page = await postsApi.list(accessToken, cursor, 20);
      const incoming = page.posts;
      const pending = await getPostOutbox(user.id);
      const pendingDeletes = new Set(pending.filter((item) => item.kind === 'delete').map((item) => item.postId));
      if (!append) {
        const keepIds = [...incoming.map((post) => post.id), ...pending.filter((item) => item.kind === 'create').map((item) => item.id)];
        const removed = await retainCachedPosts(user.id, keepIds);
        const removedIds = removed.map((post) => post.id);
        await removePostOutboxForPosts(user.id, removedIds);
        setOutbox(pending.filter((item) => !item.postId || !removedIds.includes(item.postId)));
        await removeCachedMedia(removed.flatMap((post) => post.media.flatMap((media) => {
          const key = `post:${post.id}:${media.id}`;
          return [key, `${key}:thumb`];
        })));
      }
      setPosts((current) => {
        const byId = new Map((append ? current : current.filter((post) => post.pending)).map((post) => [post.id, post]));
        for (const post of incoming) {
          if (!pendingDeletes.has(post.id)) byId.set(post.id, post);
        }
        return [...byId.values()].sort((first, second) =>
          second.createdAt.localeCompare(first.createdAt) || second.id.localeCompare(first.id));
      });
      await Promise.all(incoming.map((post) => saveCachedPost(user.id, post)));
      setOutbox(pending);
      void cachePostMedia(incoming);
      setNextCursor(page.nextCursor);
      setError('');
    } catch (cause) {
      const cached = await getCachedPosts(user.id);
      if (cached.length) {
        const pending = await getPostOutbox(user.id);
        const pendingDeletes = new Set(pending.filter((item) => item.kind === 'delete').map((item) => item.postId));
        setOutbox(pending);
        setPosts(cached.filter((post) => !pendingDeletes.has(post.id)).map((post) => {
          const failedItem = pending.find((item) => item.id === post.id);
          return {
            ...post,
            pending: Boolean(failedItem),
            uploadFailed: Boolean(failedItem?.lastError),
            uploadError: failedItem?.lastError || undefined,
          };
        }));
        await hydrateCachedMedia(cached);
      } else setError(cause instanceof Error ? cause.message : t('errorTitle'));
    } finally {
      setLoading(false);
      setRefreshing(false);
      setLoadingMore(false);
    }
  }, [accessToken, cachePostMedia, hydrateCachedMedia, isOnline, lastSyncedAt, t, user?.id]);

  useEffect(() => {
    void loadFeed();
  }, [loadFeed]);

  useEffect(() => subscribeLocalChanges(() => {
    if (!user?.id) return;
    void Promise.all([getCachedPosts(user.id), getPostOutbox(user.id)]).then(([cached, pending]) => {
      setOutbox(pending);
      const pendingDeletes = new Set(pending.filter((item) => item.kind === 'delete').map((item) => item.postId));
      setPosts((current) => {
        const byId = new Map(current.filter((post) => !pendingDeletes.has(post.id)).map((post) => [post.id, post]));
        for (const post of cached) {
          if (pendingDeletes.has(post.id)) continue;
          const failedItem = pending.find((item) => item.id === post.id);
          byId.set(post.id, {
            ...post,
            pending: Boolean(failedItem),
            uploadFailed: Boolean(failedItem?.lastError),
            uploadError: failedItem?.lastError || undefined,
          });
        }
        return [...byId.values()].sort((first, second) => second.createdAt.localeCompare(first.createdAt));
      });
    });
  }), [user?.id]);

  useEffect(() => {
    if (!user?.id || !accessToken) return;
    return realtimeSocketManager.subscribeInbox(user.id, accessToken, (event) => {
      if (event.type !== 'blocks_updated' || event.data.userId !== user.id || event.data.action !== 'blocked') return;
      const blockedId = event.data.blockedUserId;
      const hidden = posts.filter((post) => post.authorId === blockedId);
      const hiddenIds = hidden.map((post) => post.id);
      setPosts((current) => current.filter((post) => post.authorId !== blockedId));
      setOutbox((current) => current.filter((item) => !item.postId || !hiddenIds.includes(item.postId)));
      void removeCachedPostsByAuthor(user.id, blockedId);
      void removePostOutboxForPosts(user.id, hiddenIds);
      void removeCachedMedia(hidden.flatMap((post) => post.media.flatMap((media) => {
        const key = `post:${post.id}:${media.id}`;
        return [key, `${key}:thumb`];
      })));
    });
  }, [accessToken, posts, user?.id]);

  const handleRefresh = () => {
    setRefreshing(true);
    void loadFeed();
  };

  const loadMore = () => {
    if (!nextCursor || loadingMore || isOnline === false) return;
    setLoadingMore(true);
    void loadFeed(nextCursor, true);
  };

  const selectMedia = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images', 'videos'],
        allowsEditing: false,
        quality: 1,
        videoMaxDuration: 180,
      });
      const asset = result.assets?.[0];
      if (result.canceled || !asset) return;
      if (asset.type === 'video') {
        const durationSeconds = Math.ceil((asset.duration ?? 0) / 1000);
        if (!durationSeconds || durationSeconds > 180) {
          Alert.alert(t('title'), t('videoDurationLimit'));
          return;
        }
        const thumbnail = await createVideoThumbnail(asset.uri);
        setDraftMedia({
          type: 'video', uri: asset.uri, mimeType: videoMimeType(asset.fileName, asset.mimeType),
          size: asset.fileSize ?? 0, width: asset.width, height: asset.height, durationSeconds,
          thumbnailUri: thumbnail.uri,
        });
      } else {
        setDraftMedia({
          type: 'image', uri: asset.uri, mimeType: asset.mimeType ?? 'image/jpeg',
          size: asset.fileSize ?? 0, width: asset.width, height: asset.height,
        });
      }
    } catch (cause) {
      Alert.alert(t('title'), cause instanceof Error ? cause.message : t('errorTitle'));
    }
  };

  const publish = async () => {
    if (!user?.id || !body.trim() && !caption.trim() && !draftMedia) {
      Alert.alert(t('title'), t('emptyPost'));
      return;
    }
    const id = Crypto.randomUUID();
    setPublishing(true);
    try {
      let storedMedia = draftMedia;
      if (draftMedia) {
        const uri = draftMedia.type === 'video'
          ? await persistPendingVideo(id, `post.${draftMedia.mimeType.split('/')[1]}`, draftMedia.uri)
          : await persistPendingImage(id, 0, draftMedia.uri);
        const thumbnailUri = draftMedia.thumbnailUri
          ? await persistPendingImage(`${id}-thumbnail`, 0, draftMedia.thumbnailUri)
          : undefined;
        storedMedia = { ...draftMedia, uri, thumbnailUri };
      }
      const item: PostOutboxItem = {
        id,
        userId: user.id,
        kind: 'create',
        body: body.trim(),
        caption: caption.trim(),
        idempotencyKey: id,
        media: storedMedia,
        createdAt: new Date().toISOString(),
        attempts: 0,
        nextAttemptAt: 0,
      };
      await enqueuePostOperation(item);
      const localPost: FeedPost = {
        id,
        authorId: user.id,
        displayName: user.displayName,
        username: user.username,
        avatarUrl: user.avatarUrl ?? null,
        isVerified: Boolean(user.isVerified),
        isOfficial: user.username === 'mboa.messenger',
        body: item.body || null,
        caption: item.caption || null,
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        likeCount: 0,
        commentCount: 0,
        shareCount: 0,
        originalPostId: null,
        originalPost: null,
        isLiked: false,
        media: storedMedia ? [{
          id: `local-${id}`,
          type: storedMedia.type,
          mimeType: storedMedia.mimeType,
          size: storedMedia.size,
          width: storedMedia.width,
          height: storedMedia.height,
          durationSeconds: storedMedia.durationSeconds ?? null,
          url: storedMedia.uri,
          thumbnailUrl: storedMedia.thumbnailUri ?? null,
        }] : [],
        pending: true,
      };
      setPosts((current) => [localPost, ...current]);
      await saveCachedPost(user.id, localPost);
      await hydrateCachedMedia([localPost]);
      setOutbox((current) => [...current.filter((entry) => entry.id !== item.id), item]);
      setCreateVisible(false);
      setBody('');
      setCaption('');
      setDraftMedia(undefined);
      if (Platform.OS === 'web' && draftMedia?.thumbnailUri?.startsWith('blob:')) {
        URL.revokeObjectURL(draftMedia.thumbnailUri);
      }
      if (isOnline) wakeSync();
      else setError(t('pending'));
    } catch (cause) {
      Alert.alert(t('title'), cause instanceof Error ? cause.message : t('uploadFailed'));
    } finally {
      setPublishing(false);
    }
  };

  const toggleLike = async (post: FeedPost) => {
    if (!user?.id) return;
    const liked = !post.isLiked;
    const changed = { ...post, isLiked: liked, likeCount: Math.max(0, post.likeCount + (liked ? 1 : -1)) };
    setPosts((current) => current.map((item) => item.id === post.id ? changed : item));
    await saveCachedPost(user.id, changed);
    const id = Crypto.randomUUID();
    if (isOnline && accessToken && !post.pending) {
      try {
        const result = await postsApi.like(post.id, liked, accessToken);
        const corrected = { ...changed, likeCount: result.likeCount };
        setPosts((current) => current.map((item) => item.id === post.id ? corrected : item));
        await saveCachedPost(user.id, corrected);
      } catch {
        setPosts((current) => current.map((item) => item.id === post.id ? post : item));
        await saveCachedPost(user.id, post);
      }
    } else {
      await enqueuePostOperation({
        id, userId: user.id, kind: 'like', postId: post.id, liked,
        idempotencyKey: id, createdAt: new Date().toISOString(), attempts: 0, nextAttemptAt: 0,
      });
      if (isOnline) wakeSync();
    }
  };

  const openComments = async (post: FeedPost) => {
    setCommentsPost(post);
    setComments([]);
    if (!user?.id) return;
    const cached = await getCachedPostComments(user.id, post.id);
    setComments(cached);
    if (accessToken && isOnline) {
      try {
        const result = await postsApi.comments(post.id, accessToken);
        setComments(result.comments);
        await saveCachedPostComments(user.id, post.id, result.comments);
      } catch { /* The local copy remains available. */ }
    }
  };

  const sendComment = async () => {
    if (!commentsPost || !user?.id || !commentText.trim()) return;
    const id = Crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const comment: PostComment = { id, authorId: user.id, body: commentText.trim(), createdAt, displayName: user.displayName, username: user.username, isVerified: user.isVerified };
    const next = [...comments, comment];
    setComments(next);
    setCommentText('');
    setPosts((current) => current.map((post) => {
      if (post.id !== commentsPost.id) return post;
      const changed = { ...post, commentCount: post.commentCount + 1 };
      void saveCachedPost(user.id, changed);
      return changed;
    }));
    await saveCachedPostComments(user.id, commentsPost.id, next);
    if (accessToken && isOnline && !commentsPost.pending) {
      try {
        const result = await postsApi.addComment(commentsPost.id, comment.body, id, accessToken);
        const confirmedComment = { ...comment, ...result.comment };
        setComments((current) => current.map((item) => item.id === id ? confirmedComment : item));
        const confirmedComments = next.map((item) => item.id === id ? confirmedComment : item);
        await saveCachedPostComments(user.id, commentsPost.id, confirmedComments);
      } catch {
        await enqueuePostOperation({ id, userId: user.id, kind: 'comment', postId: commentsPost.id, body: comment.body, idempotencyKey: id, createdAt, attempts: 0, nextAttemptAt: 0 });
        wakeSync();
      }
    } else {
      await enqueuePostOperation({ id, userId: user.id, kind: 'comment', postId: commentsPost.id, body: comment.body, idempotencyKey: id, createdAt, attempts: 0, nextAttemptAt: 0 });
      if (isOnline) wakeSync();
    }
  };

  const openLikes = async (post: FeedPost) => {
    setLikesPost(post);
    if (!accessToken || !isOnline || post.pending) return;
    const result = await postsApi.likes(post.id, accessToken);
    setLikedUsers(result.users);
  };

  const openShare = async (post: FeedPost) => {
    setShareComment('');
    setShareMode('menu');
    setSharePost(post);
  };

  const retryPost = async (postId: string) => {
    const item = outbox.find((entry) => entry.id === postId);
    if (!item) return;
    const retry = { ...item, attempts: 0, nextAttemptAt: 0, lastError: undefined };
    await enqueuePostOperation(retry);
    setOutbox((current) => current.map((entry) => entry.id === postId ? retry : entry));
    setPosts((current) => current.map((post) => post.id === postId
      ? { ...post, uploadFailed: false, uploadError: undefined }
      : post));
    wakeSync();
  };

  const discardPost = async (postId: string) => {
    const item = outbox.find((entry) => entry.id === postId);
    if (item?.media?.type === 'image') await removePendingImage(item.media.uri);
    if (item?.media?.type === 'video') {
      await removePendingVideo({
        uri: item.media.uri,
        thumbnailUri: item.media.thumbnailUri ?? '',
        mimeType: item.media.mimeType as 'video/mp4' | 'video/quicktime' | 'video/webm',
        fileName: 'post-video', size: item.media.size, width: item.media.width,
        height: item.media.height, durationSeconds: item.media.durationSeconds ?? 1,
      });
    }
    await removePostOutboxItem(postId);
    await removeCachedMedia([`post:${postId}:local-${postId}`, `post:${postId}:local-${postId}:thumb`]);
    if (user?.id) {
      const cached = await getCachedPosts(user.id);
      await retainCachedPosts(user.id, cached.filter((post) => post.id !== postId).map((post) => post.id));
    }
    setOutbox((current) => current.filter((entry) => entry.id !== postId));
    setPosts((current) => current.filter((post) => post.id !== postId));
  };

  const discardPostOperation = async (operationId: string) => {
    const item = outbox.find((entry) => entry.id === operationId);
    if (!item) return;
    if (item.kind === 'create') {
      await discardPost(item.id);
      return;
    }
    await removePostOutboxItem(operationId);
    setOutbox((current) => current.filter((entry) => entry.id !== operationId));
    if (item.kind === 'like' && item.postId && user?.id) {
      const cached = await getCachedPosts(user.id);
      const post = cached.find((candidate) => candidate.id === item.postId);
      if (post) {
        const restored = { ...post, isLiked: !item.liked, likeCount: Math.max(0, post.likeCount + (item.liked ? -1 : 1)) };
        await saveCachedPost(user.id, restored);
        setPosts((current) => current.map((entry) => entry.id === restored.id ? restored : entry));
      }
    }
    if (item.kind === 'comment' && item.postId && user?.id) {
      const cachedComments = await getCachedPostComments(user.id, item.postId);
      await saveCachedPostComments(user.id, item.postId, cachedComments.filter((comment) => comment.id !== item.id));
      const cached = await getCachedPosts(user.id);
      const post = cached.find((candidate) => candidate.id === item.postId);
      if (post) {
        const restored = { ...post, commentCount: Math.max(0, post.commentCount - 1) };
        await saveCachedPost(user.id, restored);
        setPosts((current) => current.map((entry) => entry.id === restored.id ? restored : entry));
      }
    }
  };

  const publicPostUrl = (postId: string) => `https://mboamessenger.com/p/${encodeURIComponent(postId)}`;

  const shareNow = async (post: FeedPost) => {
    if (!user?.id) return;
    const idempotencyKey = Crypto.randomUUID();
    if (!accessToken || isOnline === false) {
      await enqueuePostOperation({
        id: Crypto.randomUUID(),
        userId: user.id,
        kind: 'share',
        postId: post.originalPostId ?? post.id,
        body: '',
        idempotencyKey,
        createdAt: new Date().toISOString(),
        attempts: 0,
        nextAttemptAt: 0,
      });
      setSharePost(null);
      Alert.alert(t('title'), t('shareQueued'));
      return;
    }
    try {
      const repost = await postsApi.share(post.originalPostId ?? post.id, {
        comment: '',
        idempotencyKey,
      }, accessToken);
      setPosts((current) => [repost, ...current.filter((item) => item.id !== repost.id)]);
      await saveCachedPost(user.id, repost);
      setSharePost(null);
      Alert.alert(t('title'), t('sharedToFeed'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('errorTitle'));
    }
  };

  const shareWithComment = async () => {
    if (!sharePost || !user?.id) return;
    const idempotencyKey = Crypto.randomUUID();
    if (!accessToken || isOnline === false) {
      await enqueuePostOperation({
        id: Crypto.randomUUID(),
        userId: user.id,
        kind: 'share',
        postId: sharePost.originalPostId ?? sharePost.id,
        body: shareComment.trim(),
        idempotencyKey,
        createdAt: new Date().toISOString(),
        attempts: 0,
        nextAttemptAt: 0,
      });
      setSharePost(null);
      setShareMode('menu');
      Alert.alert(t('title'), t('shareQueued'));
      return;
    }
    try {
      const repost = await postsApi.share(sharePost.originalPostId ?? sharePost.id, {
        comment: shareComment.trim(),
        idempotencyKey,
      }, accessToken);
      setPosts((current) => [repost, ...current.filter((item) => item.id !== repost.id)]);
      await saveCachedPost(user.id, repost);
      setSharePost(null);
      setShareMode('menu');
      Alert.alert(t('title'), t('sharedToFeed'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('errorTitle'));
    }
  };

  const shareToStory = async () => {
    if (!sharePost || !user?.id) return;
    setShareStoryError('');
    const storyId = Crypto.randomUUID();
    if (!accessToken || isOnline === false) {
      const createdAt = new Date().toISOString();
      const pendingStory: Story = {
        id: storyId,
        userId: user.id,
        displayName: user.displayName,
        isVerified: Boolean(user.isVerified),
        avatarUrl: user.avatarUrl ?? null,
        type: 'text',
        text: null,
        caption: shareComment.trim() || null,
        mediaUrl: null,
        thumbnailUrl: null,
        mediaSize: null,
        width: null,
        height: null,
        thumbnailSize: null,
        backgroundColor: '#155B45',
        pattern: 'none',
        font: 'sans',
        durationSeconds: 5,
        sharedPostId: sharePost.originalPostId ?? sharePost.id,
        createdAt,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        viewed: false,
        viewCount: 0,
        uploadState: 'queued',
        idempotencyKey: storyId,
      };
      await saveStoryPublishOutbox({
        id: storyId,
        userId: user.id,
        story: pendingStory,
        caption: shareComment.trim(),
        idempotencyKey: storyId,
        status: 'queued',
        progress: 0,
        attempts: 0,
        createdAt,
      });
      setSharePost(null);
      setShareMode('menu');
      Alert.alert(t('title'), t('storyShareQueued'));
      return;
    }
    setSharingToStory(true);
    try {
      await storyApi.createSharedPost({
        postId: sharePost.originalPostId ?? sharePost.id,
        caption: shareComment.trim(),
      }, accessToken);
      setSharePost(null);
      setShareMode('menu');
      Alert.alert(t('title'), t('sharedToStory'));
    } catch (cause) {
      const message = getApiErrorMessage(cause, t('errorTitle'));
      if (!message) return;
      setShareStoryError(message);
      Alert.alert(t('title'), message);
    } finally {
      setSharingToStory(false);
    }
  };

  const openConversations = async () => {
    if (!accessToken) {
      return;
    }
    try {
      setConversations(await conversationApi.list(accessToken));
      setShareMode('conversation');
    } catch (cause) {
      const message = getApiErrorMessage(cause, t('errorTitle'));
      if (message) setError(message);
    }
  };

  const copyPostLink = async (post: FeedPost) => {
    await Clipboard.setStringAsync(publicPostUrl(post.originalPostId ?? post.id));
    setSharePost(null);
  };

  const shareSystem = async (post: FeedPost) => {
    const url = publicPostUrl(post.originalPostId ?? post.id);
    await ReactNativeShare.share({ url, message: url });
  };

  const shareToConversation = async (conversation: Conversation) => {
    if (!sharePost || !accessToken) return;
    try {
      await conversationApi.sendMessage(conversation.id, {
        clientMessageId: Crypto.randomUUID(),
        text: t('sharedPost'),
        sharedPostId: sharePost.id,
      }, accessToken);
      setSharePost(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('errorTitle'));
    }
  };

  const deletePost = async (post: FeedPost) => {
    if ((!post.pending && !accessToken) || !await confirm(t('confirmDelete'))) return;
    if (post.pending) {
      await discardPost(post.id);
      setMenuPost(null);
      return;
    }
    if (!user?.id) return;
    const operationId = Crypto.randomUUID();
    const operation: PostOutboxItem = {
      id: operationId,
      userId: user.id,
      kind: 'delete',
      postId: post.id,
      idempotencyKey: operationId,
      createdAt: new Date().toISOString(),
      attempts: 0,
      nextAttemptAt: 0,
    };
    setPosts((current) => current.filter((item) => item.id !== post.id));
    try {
      if (isOnline === false) {
        await enqueuePostOperation(operation);
        setOutbox((current) => [...current, operation]);
        await removeCachedMedia(post.media.flatMap((media) => [`post:${post.id}:${media.id}`, `post:${post.id}:${media.id}:thumb`]));
        void wakeSync();
        Alert.alert(t('title'), 'Suppression en attente.');
      } else {
        if (!accessToken) throw new Error(t('errorTitle'));
        await postsApi.delete(post.id, accessToken, operation.idempotencyKey);
        if (user?.id) {
          const cached = await getCachedPosts(user.id);
          await retainCachedPosts(user.id, cached.filter((item) => item.id !== post.id).map((item) => item.id));
        }
        await removeCachedMedia(post.media.flatMap((media) => [`post:${post.id}:${media.id}`, `post:${post.id}:${media.id}:thumb`]));
      }
    } catch (cause) {
      setPosts((current) => current.some((item) => item.id === post.id)
        ? current
        : [...current, post].sort((first, second) => second.createdAt.localeCompare(first.createdAt)));
      setError(cause instanceof Error ? cause.message : t('errorTitle'));
    }
    setMenuPost(null);
  };

  const reportPost = async (post: FeedPost) => {
    if (!accessToken) return;
    try { await postsApi.report(post.id, 'Inappropriate content', accessToken); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('errorTitle')); }
    setMenuPost(null);
  };

  const viewabilityChanged = useRef(({ viewableItems }: { viewableItems: Array<{ item: FeedPost; isViewable?: boolean }> }) => {
    const visible = viewableItems.find((item) => item.isViewable && item.item.media.some((media) => media.type === 'video'));
    setActiveVideoId(visible?.item.id ?? null);
  }).current;

  const renderPost = ({ item }: { item: FeedPost }) => (
    <PostCard
      post={item}
      locale={i18n.language}
      mediaUris={mediaUris}
      activeVideoId={activeVideoId}
      onLike={() => void toggleLike(item)}
      onLikes={() => void openLikes(item)}
      onComments={() => void openComments(item)}
      onShare={() => void openShare(item)}
      onMenu={() => setMenuPost(item)}
      onOpenMedia={(mediaPost, index, origin, videoPositionSeconds) => {
        setActiveVideoId(null);
        setMediaViewer({ post: mediaPost ?? item, index, origin, videoPositionSeconds });
      }}
      onRetry={() => void retryPost(item.id)}
      onDiscard={() => void discardPost(item.id)}
      uploadProgress={uploadingPostId === item.id ? uploadProgress : null}
      failedOperations={outbox.filter((operation) => operation.postId === item.id && operation.lastError)}
      onRetryOperation={(operationId) => void retryPost(operationId)}
      onDiscardOperation={(operationId) => void discardPostOperation(operationId)}
      t={t}
    />
  );

  const onWeb = Platform.OS === 'web';
  const maxWidth = Math.min(width, 700);

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Header title={t('title')} />
      <FlashList
        ref={listRef}
        data={posts}
        keyExtractor={(item) => item.id}
        renderItem={renderPost}
        onEndReached={loadMore}
        onEndReachedThreshold={0.45}
        onViewableItemsChanged={viewabilityChanged}
        viewabilityConfig={{ itemVisiblePercentThreshold: 55 }}
        refreshing={refreshing}
        onRefresh={handleRefresh}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.primary} />}
        ListHeaderComponent={(
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('newPost')}
            onPress={() => setCreateVisible(true)}
            style={{ maxWidth, width: '100%', alignSelf: 'center', padding: spacing.md, marginVertical: spacing.sm, backgroundColor: colors.surface, borderRadius: radii.md, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
          >
            <Avatar name={user?.displayName ?? ''} initials={user?.displayName.slice(0, 1) ?? 'M'} size={44} />
            <Text style={{ flex: 1, color: colors.mutedText, fontSize: typography.body }}>{t('newPost')}</Text>
            <AppIcon name="add" size={22} color={colors.primary} />
          </Pressable>
        )}
        ListEmptyComponent={loading ? (
          <View style={{ maxWidth, width: '100%', alignSelf: 'center', padding: spacing.xl, gap: spacing.md }}>
            <View style={{ height: 56, backgroundColor: colors.raised, borderRadius: radii.md }} />
            <View style={{ height: 300, backgroundColor: colors.raised, borderRadius: radii.md }} />
            <View style={{ height: 48, backgroundColor: colors.raised, borderRadius: radii.md }} />
          </View>
        ) : error ? (
          <View style={{ maxWidth, width: '100%', alignSelf: 'center', padding: spacing.xl, gap: spacing.md }}>
            <Text accessibilityRole="alert" style={{ color: colors.text, textAlign: 'center' }}>{t('errorTitle')}</Text>
            <Button label={t('retry')} onPress={() => { setLoading(true); void loadFeed(); }} />
          </View>
        ) : (
          <EmptyState title={t('emptyTitle')} description={t('emptyBody')} />
        )}
        ListFooterComponent={loadingMore ? <ActivityIndicator color={colors.primary} style={{ padding: spacing.lg }} /> : null}
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
      />

      <Modal visible={createVisible} animationType="slide" onRequestClose={() => setCreateVisible(false)}>
        <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: spacing.xl }}>
          <Header title={t('createTitle')} onBack={() => setCreateVisible(false)} />
          <ScrollView contentContainerStyle={{ maxWidth, width: '100%', alignSelf: 'center', padding: spacing.md, gap: spacing.md }}>
            <TextInput value={body} onChangeText={setBody} multiline maxLength={5000} placeholder={t('bodyPlaceholder')} placeholderTextColor={colors.mutedText} style={{ minHeight: 140, padding: spacing.md, color: colors.text, backgroundColor: colors.surface, borderRadius: radii.md, textAlignVertical: 'top' }} />
            {draftMedia ? (
              <View style={{ position: 'relative', aspectRatio: Math.max(0.5, Math.min(2, draftMedia.width / draftMedia.height)), backgroundColor: colors.raised, borderRadius: radii.md, overflow: 'hidden' }}>
                {draftMedia.type === 'image'
                  ? <Image source={{ uri: draftMedia.uri }} style={{ width: '100%', height: '100%' }} contentFit="contain" />
                  : <Image source={{ uri: draftMedia.thumbnailUri }} style={{ width: '100%', height: '100%' }} contentFit="contain" />}
                <Pressable accessibilityRole="button" accessibilityLabel={t('removeMedia')} onPress={() => setDraftMedia(undefined)} style={{ position: 'absolute', right: spacing.sm, top: spacing.sm, width: 48, height: 48, borderRadius: radii.pill, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center' }}>
                  <AppIcon name="close" size={22} color="#FFFFFF" />
                </Pressable>
              </View>
            ) : null}
            <TextInput value={caption} onChangeText={setCaption} maxLength={300} placeholder={t('captionPlaceholder')} placeholderTextColor={colors.mutedText} style={{ minHeight: 48, padding: spacing.md, color: colors.text, backgroundColor: colors.surface, borderRadius: radii.md }} />
            <Button label={t('pickMedia')} variant="outline" onPress={() => void selectMedia()} />
          </ScrollView>
          <ChatKeyboardStickyView offset={{ closed: spacing.md, opened: 0 }}>
            <View style={{ maxWidth, width: '100%', alignSelf: 'center', padding: spacing.md, paddingBottom: spacing.xl }}>
              <Button label={publishing ? t('publishing') : t('publish')} loading={publishing} onPress={() => void publish()} />
            </View>
          </ChatKeyboardStickyView>
        </View>
      </Modal>

      {mediaViewer ? (
        <PostMediaViewer
          post={mediaViewer.post}
          media={mediaViewer.post.media}
          initialIndex={mediaViewer.index}
          origin={mediaViewer.origin}
          mediaUris={mediaUris}
          isOnline={isOnline !== false}
          accessToken={accessToken}
          initialVideoPositionSeconds={mediaViewer.videoPositionSeconds}
          onClose={() => {
            setMediaViewer(null);
            setActiveVideoId(mediaViewer.post.id);
          }}
          onLike={() => void toggleLike(mediaViewer.post)}
          onComments={() => void openComments(mediaViewer.post)}
          onShare={() => void openShare(mediaViewer.post)}
        />
      ) : null}

      <Modal visible={Boolean(commentsPost)} animationType="slide" transparent onRequestClose={() => setCommentsPost(null)}>
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
          <View style={{ height: '82%', backgroundColor: colors.background, borderTopLeftRadius: radii.lg, borderTopRightRadius: radii.lg, overflow: 'hidden' }}>
            <View style={{ minHeight: 58, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, borderBottomWidth: 1, borderColor: colors.border }}>
              <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', fontSize: typography.body }}>{t('comments')}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t('close')} onPress={() => setCommentsPost(null)} style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}><AppIcon name="close" size={22} color={colors.text} /></Pressable>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, padding: spacing.md, gap: spacing.md }}>
              {comments.length ? comments.map((comment) => (
                <View key={comment.id} style={{ flexDirection: 'row', gap: spacing.sm }}>
                  <Avatar name={comment.displayName ?? ''} initials={comment.displayName?.slice(0, 1) ?? 'M'} size={38} source={comment.avatarUrl ? { uri: comment.avatarUrl } : undefined} />
                  <View style={{ flex: 1, backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md }}>
                    <Username name={comment.displayName ?? comment.username ?? ''} isVerified={comment.isVerified} textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }} />
                    <Text style={{ color: colors.text, paddingTop: spacing.xs }}>{comment.body}</Text>
                    {comment.authorId === user?.id || user?.username === 'mboa.messenger' ? (
                      <Pressable accessibilityRole="button" onPress={() => void deleteComment(comment)} style={{ minHeight: 48, justifyContent: 'center', alignSelf: 'flex-start' }}><Text style={{ color: colors.danger, fontSize: typography.caption }}>{t('deleteComment')}</Text></Pressable>
                    ) : null}
                  </View>
                </View>
              )) : <Text style={{ color: colors.mutedText, textAlign: 'center', padding: spacing.xl }}>{t('noComments')}</Text>}
            </ScrollView>
            <ChatKeyboardStickyView offset={{ closed: spacing.md, opened: 0 }}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm, padding: spacing.md, backgroundColor: colors.surface, borderTopWidth: 1, borderColor: colors.border }}>
                <TextInput value={commentText} onChangeText={setCommentText} multiline maxLength={2000} placeholder={t('commentPlaceholder')} placeholderTextColor={colors.mutedText} style={{ flex: 1, maxHeight: 120, minHeight: 48, padding: spacing.md, color: colors.text, backgroundColor: colors.background, borderRadius: radii.md }} />
                <Pressable accessibilityRole="button" accessibilityLabel={t('sendComment')} onPress={() => void sendComment()} style={{ width: 48, height: 48, borderRadius: radii.pill, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' }}><AppIcon name="send" size={20} color={colors.onPrimary} /></Pressable>
              </View>
            </ChatKeyboardStickyView>
          </View>
        </View>
      </Modal>

      <Modal visible={Boolean(likesPost)} animationType="slide" transparent onRequestClose={() => setLikesPost(null)}>
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
          <View style={{ maxHeight: '75%', backgroundColor: colors.background, borderTopLeftRadius: radii.lg, borderTopRightRadius: radii.lg, padding: spacing.lg }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48 }}>
              <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold' }}>{t('likesTitle')}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t('close')} onPress={() => setLikesPost(null)} style={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}><AppIcon name="close" size={22} color={colors.text} /></Pressable>
            </View>
            <ScrollView>{likedUsers.map((likedUser) => <View key={likedUser.id} style={{ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: spacing.md }}><Avatar name={likedUser.displayName} initials={likedUser.displayName.slice(0, 1)} size={40} source={likedUser.avatarUrl ? { uri: likedUser.avatarUrl } : undefined} /><Username name={likedUser.displayName} isVerified={likedUser.isVerified} textStyle={{ color: colors.text }} /></View>)}</ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={Boolean(menuPost)} transparent animationType="fade" onRequestClose={() => setMenuPost(null)}>
        <Pressable onPress={() => setMenuPost(null)} style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
          <View style={{ padding: spacing.md, backgroundColor: colors.surface, borderTopLeftRadius: radii.lg, borderTopRightRadius: radii.lg, gap: spacing.xs }}>
            {menuPost && (menuPost.authorId === user?.id || user?.username === 'mboa.messenger') ? <MenuItem label={t('delete')} color={colors.danger} onPress={() => void deletePost(menuPost)} /> : null}
            {menuPost && menuPost.authorId !== user?.id ? <MenuItem label={t('report')} color={colors.text} onPress={() => void reportPost(menuPost)} /> : null}
            <MenuItem label={t('cancel')} color={colors.text} onPress={() => setMenuPost(null)} />
          </View>
        </Pressable>
      </Modal>

      <Modal visible={Boolean(sharePost)} animationType="slide" transparent onRequestClose={() => setSharePost(null)}>
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
          <View style={{ maxHeight: '82%', backgroundColor: colors.background, borderTopLeftRadius: radii.lg, borderTopRightRadius: radii.lg, padding: spacing.md }}>
            {shareMode === 'menu' ? (
              <>
                <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', padding: spacing.md }}>{t('share')}</Text>
                <MenuItem label={t('shareNow')} onPress={() => sharePost && void shareNow(sharePost)} color={colors.text} />
                <MenuItem label={t('shareWithComment')} onPress={() => setShareMode('comment')} color={colors.text} />
                <MenuItem label={t('shareToStory')} onPress={() => {
                  setShareStoryError('');
                  setShareMode('story');
                }} color={colors.text} />
                <MenuItem label={t('sendToConversation')} onPress={() => void openConversations()} color={colors.text} />
                {sharePost ? <MenuItem label={t('copyLink')} onPress={() => void copyPostLink(sharePost)} color={colors.text} /> : null}
                {sharePost ? <MenuItem label={t('shareSystem')} onPress={() => void shareSystem(sharePost)} color={colors.text} /> : null}
                <MenuItem label={t('cancel')} onPress={() => setSharePost(null)} color={colors.text} />
              </>
            ) : shareMode === 'conversation' ? (
              <>
                <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', padding: spacing.md }}>{t('selectConversation')}</Text>
                <ScrollView>{conversations.length ? conversations.map((conversation) => <Pressable key={conversation.id} accessibilityRole="button" onPress={() => void shareToConversation(conversation)} style={{ minHeight: 56, justifyContent: 'center', borderBottomWidth: 1, borderColor: colors.border }}><Text style={{ color: colors.text }}>{conversation.title}</Text></Pressable>) : <Text style={{ color: colors.mutedText, padding: spacing.lg }}>{t('noConversations')}</Text>}</ScrollView>
                <Button label={t('cancel')} variant="text" onPress={() => setShareMode('menu')} />
              </>
            ) : shareMode === 'comment' ? (
              <>
                <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', padding: spacing.md }}>{t('shareWithComment')}</Text>
                {sharePost?.originalPost ?? sharePost ? (
                  <View style={{ maxHeight: 260, opacity: 1, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md, overflow: 'hidden' }}>
                    <PostCard
                      post={(sharePost.originalPost as FeedPost | null) ?? sharePost}
                      locale={i18n.language}
                      mediaUris={mediaUris}
                      activeVideoId={null}
                      onLike={() => undefined}
                      onLikes={() => undefined}
                      onComments={() => undefined}
                      onShare={() => undefined}
                      onMenu={() => undefined}
                      onOpenMedia={() => undefined}
                      onRetry={() => undefined}
                      onDiscard={() => undefined}
                      uploadProgress={null}
                      failedOperations={[]}
                      onRetryOperation={() => undefined}
                      onDiscardOperation={() => undefined}
                      t={t}
                    />
                  </View>
                ) : null}
                <TextInput value={shareComment} onChangeText={setShareComment} multiline maxLength={5000} placeholder={t('shareCommentPlaceholder')} placeholderTextColor={colors.mutedText} style={{ minHeight: 96, marginTop: spacing.sm, padding: spacing.md, color: colors.text, backgroundColor: colors.surface, borderRadius: radii.md }} />
                <ChatKeyboardStickyView offset={{ closed: spacing.md, opened: 0 }}>
                  <View style={{ flexDirection: 'row', gap: spacing.sm, paddingTop: spacing.md }}>
                    <Button label={t('cancel')} variant="outline" onPress={() => setShareMode('menu')} />
                    <View style={{ flex: 1 }}><Button label={t('publish')} onPress={() => void shareWithComment()} /></View>
                  </View>
                </ChatKeyboardStickyView>
              </>
            ) : (
              <>
                <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold', padding: spacing.md }}>{t('shareToStory')}</Text>
                <TextInput value={shareComment} onChangeText={setShareComment} maxLength={300} placeholder={t('storyCaptionPlaceholder')} placeholderTextColor={colors.mutedText} style={{ minHeight: 48, padding: spacing.md, color: colors.text, backgroundColor: colors.surface, borderRadius: radii.md }} />
                {shareStoryError ? <Text accessibilityRole="alert" style={{ color: colors.danger, paddingHorizontal: spacing.md, paddingTop: spacing.sm }}>{shareStoryError}</Text> : null}
                <ChatKeyboardStickyView offset={{ closed: spacing.md, opened: 0 }}>
                  <View style={{ flexDirection: 'row', gap: spacing.sm, paddingTop: spacing.md }}>
                    <Button label={t('cancel')} variant="outline" disabled={sharingToStory} onPress={() => setShareMode('menu')} />
                    <View style={{ flex: 1 }}><Button label={t('publish')} loading={sharingToStory} disabled={sharingToStory} onPress={() => void shareToStory()} /></View>
                  </View>
                </ChatKeyboardStickyView>
              </>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );

  async function deleteComment(comment: PostComment) {
    if (!commentsPost || !user?.id) return;
    const next = comments.filter((item) => item.id !== comment.id);
    setComments(next);
    await saveCachedPostComments(user.id, commentsPost.id, next);
    if (accessToken && isOnline) {
      try { await postsApi.deleteComment(commentsPost.id, comment.id, accessToken); }
      catch { setComments(comments); }
    }
  }
}

function confirm(message: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(window.confirm(message));
  return new Promise((resolve) => Alert.alert('Post', message, [
    { text: 'Annuler', style: 'cancel', onPress: () => resolve(false) },
    { text: 'Supprimer', style: 'destructive', onPress: () => resolve(true) },
  ], { cancelable: true, onDismiss: () => resolve(false) }));
}

const PostCard = memo(function PostCard({
  post, locale, mediaUris, activeVideoId, onLike, onLikes, onComments, onShare, onMenu, onOpenMedia, onRetry, onDiscard, uploadProgress, failedOperations, onRetryOperation, onDiscardOperation, t,
}: {
  post: FeedPost; locale: string; mediaUris: Record<string, string>; activeVideoId: string | null;
  onLike: () => void; onLikes: () => void; onComments: () => void; onShare: () => void; onMenu: () => void;
  onOpenMedia: (post: FeedPost | null, index: number, origin: MediaOrigin, videoPositionSeconds?: number) => void;
  onRetry: () => void; onDiscard: () => void;
  uploadProgress: number | null;
  failedOperations: PostOutboxItem[];
  onRetryOperation: (operationId: string) => void;
  onDiscardOperation: (operationId: string) => void;
  t: (key: string) => string;
}) {
  const { colors } = useTheme();
  const likeScale = useSharedValue(1);
  const animatedLikeStyle = useAnimatedStyle(() => ({ transform: [{ scale: likeScale.value }] }));
  const isOwner = post.pending;
  const originalPost = post.originalPost as FeedPost | null;
  return (
    <View style={{ width: '100%', maxWidth: 700, alignSelf: 'center', backgroundColor: colors.surface, marginBottom: spacing.md, borderRadius: radii.md, overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md }}>
        <Avatar name={post.displayName} initials={post.displayName.slice(0, 1)} size={44} source={post.avatarUrl ? { uri: post.avatarUrl } : undefined} />
        <View style={{ flex: 1 }}>
          <Username name={post.displayName} isVerified={post.isVerified} textStyle={{ color: colors.text, fontFamily: 'Inter_700Bold' }} />
          <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{formatRelativePostDate(post.createdAt, locale)}{post.pending ? ` · ${t('pending')}` : ''}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t('postMenu')} onPress={onMenu} style={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center' }}><AppIcon name="dotsHorizontal" size={22} color={colors.mutedText} /></Pressable>
      </View>
      {post.originalPostId ? (
        <Text style={{ color: colors.mutedText, paddingHorizontal: spacing.md, paddingBottom: spacing.sm, fontSize: typography.caption }}>
          {post.displayName} {t('sharedBy')}
        </Text>
      ) : null}
      {post.body ? <Text style={{ color: colors.text, paddingHorizontal: spacing.md, paddingBottom: spacing.md, lineHeight: 22 }}>{post.body}</Text> : null}
      {post.caption ? <Text style={{ color: colors.secondaryText, paddingHorizontal: spacing.md, paddingBottom: spacing.md, fontStyle: 'italic' }}>{post.caption}</Text> : null}
      {post.originalPostId ? (
        originalPost ? (
          <View style={{ marginHorizontal: spacing.md, marginBottom: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radii.md, overflow: 'hidden' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm }}>
              <Avatar name={originalPost.displayName} initials={originalPost.displayName.slice(0, 1)} size={38} source={originalPost.avatarUrl ? { uri: originalPost.avatarUrl } : undefined} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.text, fontFamily: 'Inter_700Bold' }}>{originalPost.displayName}</Text>
                <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>{formatRelativePostDate(originalPost.createdAt, locale)}</Text>
              </View>
            </View>
            {originalPost.body ? <Text style={{ color: colors.text, paddingHorizontal: spacing.sm, paddingBottom: spacing.sm }}>{originalPost.body}</Text> : null}
            <PostMediaCard
              postId={originalPost.id}
              media={originalPost.media}
              mediaUris={mediaUris}
              activeVideoId={activeVideoId}
              authorName={originalPost.displayName}
              authorAvatarUrl={originalPost.avatarUrl}
              caption={originalPost.caption}
              body={originalPost.body}
              likeCount={originalPost.likeCount}
              commentCount={originalPost.commentCount}
              isLiked={originalPost.isLiked}
              onOpen={(index, origin, position) => onOpenMedia(originalPost, index, origin, position)}
            />
          </View>
        ) : (
          <View style={{ marginHorizontal: spacing.md, marginBottom: spacing.md, minHeight: 72, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.border, borderRadius: radii.md }}>
            <Text style={{ color: colors.mutedText }}>{t('originalUnavailable')}</Text>
          </View>
        )
      ) : (
        <PostMediaCard
        postId={post.id}
        media={post.media}
        mediaUris={mediaUris}
        activeVideoId={activeVideoId}
        authorName={post.displayName}
        authorAvatarUrl={post.avatarUrl}
        caption={post.caption}
        body={post.body}
        likeCount={post.likeCount}
        commentCount={post.commentCount}
        isLiked={post.isLiked}
        onOpen={(index, origin, position) => onOpenMedia(null, index, origin, position)}
        />
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: spacing.xs }}>
        <Pressable accessibilityRole="button" accessibilityLabel={post.isLiked ? t('unlike') : t('like')} accessibilityState={{ selected: post.isLiked }} onPress={() => { likeScale.value = withSequence(withSpring(1.35), withSpring(1)); onLike(); }} style={{ minHeight: 52, flex: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: spacing.xs }}>
          <Animated.View style={animatedLikeStyle}><AppIcon name={post.isLiked ? 'heartFilled' : 'heart'} size={20} color={post.isLiked ? colors.danger : colors.mutedText} /></Animated.View><Text style={{ color: post.isLiked ? colors.danger : colors.mutedText }}>{t('like')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={`${t('likesTitle')}, ${post.likeCount}`} onPress={onLikes} style={{ minHeight: 52, minWidth: 44, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: colors.mutedText }}>{post.likeCount}</Text></Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={`${t('comment')}, ${post.commentCount}`} onPress={onComments} style={{ minHeight: 52, flex: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: spacing.xs }}><AppIcon name="chat" size={20} color={colors.mutedText} /><Text style={{ color: colors.mutedText }}>{post.commentCount}</Text></Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={`${t('share')}, ${post.shareCount ?? 0}`} onPress={onShare} style={{ minHeight: 52, flex: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: spacing.xs }}><AppIcon name="share" size={20} color={colors.mutedText} /><Text style={{ color: colors.mutedText }}>{post.shareCount ?? 0}</Text></Pressable>
      </View>
      {isOwner ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.md }}>
          {post.uploadFailed ? <Text style={{ color: colors.danger, flex: 1 }}>{post.uploadError ?? t('uploadFailed')}</Text> : null}
          {uploadProgress !== null ? <Text style={{ color: colors.primary, flex: 1 }}>{t('uploading')} {uploadProgress}%</Text> : null}
          <Pressable accessibilityRole="button" onPress={onRetry} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.sm }}><Text style={{ color: colors.primary }}>{t('retry')}</Text></Pressable>
          <Pressable accessibilityRole="button" onPress={onDiscard} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.sm }}><Text style={{ color: colors.danger }}>{t('discard')}</Text></Pressable>
        </View>
      ) : null}
      {failedOperations.filter((operation) => operation.kind !== 'create').map((operation) => (
        <View key={operation.id} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md }}>
          <Text style={{ color: colors.danger, flex: 1 }}>{operation.lastError ?? t('uploadFailed')}</Text>
          <Pressable accessibilityRole="button" onPress={() => onRetryOperation(operation.id)} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.xs }}><Text style={{ color: colors.primary }}>{t('retry')}</Text></Pressable>
          <Pressable accessibilityRole="button" onPress={() => onDiscardOperation(operation.id)} style={{ minHeight: 48, justifyContent: 'center', paddingHorizontal: spacing.xs }}><Text style={{ color: colors.danger }}>{t('discard')}</Text></Pressable>
        </View>
      ))}
    </View>
  );
});

function PostVideo({ uri, thumbnailUri, active, aspectRatio }: { uri: string; thumbnailUri: string; active: boolean; aspectRatio: number }) {
  return (
    <SharedVideo
      uri={uri}
      posterUri={thumbnailUri || undefined}
      active={active}
      preloadMetadata={!active}
      autoPlay={active}
      playbackBehavior="post"
      muted
      loop
      aspectRatio={aspectRatio}
      contentFit="contain"
      style={{ width: '100%' }}
    />
  );
}

function MenuItem({ label, onPress, color }: { label: string; onPress: () => void; color: string }) {
  return <Pressable accessibilityRole="button" onPress={onPress} style={{ minHeight: 52, justifyContent: 'center', paddingHorizontal: spacing.md }}><Text style={{ color, fontSize: typography.body }}>{label}</Text></Pressable>;
}