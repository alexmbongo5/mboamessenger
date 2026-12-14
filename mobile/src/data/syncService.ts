import * as Network from 'expo-network';
import { File as ExpoFile } from 'expo-file-system';
import { AppState } from 'react-native';
import { useAuthStore, type AuthUser } from '../store/auth';
import { useSyncStore } from '../store/sync';
import { useSessionLifecycleStore } from '../store/sessionLifecycle';
import {
  ApiClientError,
  blocksApi,
  conversationApi,
  getApiErrorMessage,
  postsApi,
  reportsApi,
  probeApiConnectivity,
  storyApi,
  syncApi,
  type ClientActionDiagnostic,
  type ConversationMessage,
} from '../api/client';
import {
  acknowledgeQueuedMessage,
  advanceSyncCursor,
  applySyncEvents,
  completeMessageDeletion,
  completeConversationMutation,
  completeConversationMutations,
  getPendingMessageDeletions,
  getPendingConversationMutations,
  getPendingStoryMutations,
  getOutbox,
  getLocalConversation,
  getPendingAudioSource,
  getPendingImageSource,
  getPendingDocumentSource,
  getPendingVideoSource,
  getStoryPublishOutbox,
  getSyncCursor,
  getStorySyncCursor,
  cacheLocalMedia,
  notifyMessageDeletionFailure,
  notifyConversationMutationFailure,
  rollbackConversationMutation,
  rollbackMessageDeletion,
  retryConversationMutation,
  retryMessageDeletion,
  retryStoryMutation,
  completeStoryMutation,
  saveStorySnapshot,
  saveLocalPublishedStory,
  saveStoryPublishOutbox,
  setLastSyncAt,
  saveServerConversation,
  storeLocalUser,
  updateQueuedMessage,
  enqueuePostOperation,
  enqueueReport,
  getCachedPosts,
  getCachedPostComments,
  getPostOutbox,
  getReportOutbox,
  cacheMedia,
  removeCachedMedia,
  retainCachedPosts,
  removePendingImage,
  removePendingVideo,
  removeStoryPublishOutbox,
  removePostOutboxItem,
  removeReportOutboxItem,
  saveCachedPost,
  saveCachedPostComments,
  type PostOutboxItem,
  type ReportOutboxItem,
  type StoryPublishOutboxItem,
} from './localDatabase';
import { preparePostMedia } from '../lib/posts/mediaPipeline';
import {
  createSingleFlight,
  isResolvedStoryMutationStatus,
  shouldFallbackToFullStorySync,
  shouldRetryStorySync,
  storyRetryDelay,
} from './storySyncPolicy';

const maximumAttempts = 8;
let activeSync: (() => Promise<void>) | undefined;
let isSyncing = false;
let isFlushingOutbox = false;
let syncRequestedWhileActive = false;
let accessToken: string | undefined;
let syncUserId: string | undefined;
let networkIsAvailable = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let removeNetworkListener: (() => void) | undefined;
let activeController: AbortController | undefined;
let initializationPromise: Promise<void> | undefined;
let syncRetryAttempt = 0;
let syncRetryTimer: ReturnType<typeof setTimeout> | undefined;
let connectivityProbeTimer: ReturnType<typeof setTimeout> | undefined;
type RealtimeMessageSender = (
  userId: string,
  conversationId: string,
  clientMessageId: string,
  text: string,
) => Promise<ConversationMessage | null>;
let realtimeMessageSender: RealtimeMessageSender | undefined;

export function registerRealtimeMessageSender(sender: RealtimeMessageSender): void {
  realtimeMessageSender = sender;
}
let connectivityProbeAttempt = 0;
let networkVerified = false;
let networkCheckGeneration = 0;
let networkIndicatorTimer: ReturnType<typeof setTimeout> | undefined;
let removeAppStateListener: (() => void) | undefined;
const uploadControllers = new Map<string, AbortController>();

function storySyncLog(event: string, details?: unknown): void {
  if (__DEV__) console.info(`[stories-sync] ${event}`, details ?? '');
}

function isResolvedStoryMutation(error: unknown): boolean {
  return error instanceof ApiClientError
    && isResolvedStoryMutationStatus(error.status);
}

function isTransientApiFailure(error: unknown): boolean {
  return error instanceof ApiClientError && shouldRetryStorySync(error.status, error.code);
}

function handleExpiredSession(error: unknown): boolean {
  if (!(error instanceof ApiClientError) || error.status !== 401) return false;
  if (error.code === 'ACCOUNT_DELETED') {
    useSessionLifecycleStore.getState().reportRemoteAccountDeletion();
    return true;
  }
  useAuthStore.getState().clearSession();
  return true;
}

export async function syncNow(): Promise<void> {
  if (activeSync) return activeSync();
}

async function syncStories(
  signal: AbortSignal,
  diagnosticAction?: ClientActionDiagnostic,
): Promise<void> {
  if (!accessToken || !syncUserId || !networkIsAvailable || !networkVerified) return;
  try {
    await runStorySyncSingleFlight(signal, diagnosticAction);
  } catch (error) {
    if (!handleExpiredSession(error)) scheduleSyncRetry();
    throw error;
  }
}

async function performStorySync(
  signal: AbortSignal,
  diagnosticAction?: ClientActionDiagnostic,
): Promise<void> {
  const token = accessToken;
  const viewerId = syncUserId;
  if (!token || !viewerId) return;
  let cursor = await getStorySyncCursor();
  storySyncLog('begin', { cursor });
  let hasMore = true;
  let fullSyncRetried = false;
  while (hasMore && networkIsAvailable && !signal.aborted) {
    storySyncLog('request', { cursor });
    let responseStatus: number | undefined;
    let snapshot;
    try {
      snapshot = await storyApi.sync(token, cursor, (response) => {
        responseStatus = response.status;
        storySyncLog('http-status', { status: response.status, cursor });
      }, diagnosticAction);
    } catch (error) {
      if (
        error instanceof ApiClientError
        && shouldFallbackToFullStorySync(error.code, fullSyncRetried)
      ) {
        fullSyncRetried = true;
        cursor = 0;
        storySyncLog('invalid-cursor-full-retry');
        continue;
      }
      storySyncLog('error', {
        status: responseStatus,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
    if (signal.aborted) return;
    const storyCount = snapshot.myStories.length
      + snapshot.recent.reduce((count, group) => count + group.stories.length, 0)
      + snapshot.viewed.reduce((count, group) => count + group.stories.length, 0);
    storySyncLog('validated', {
      cursor: snapshot.cursor,
      formatVersion: snapshot.formatVersion,
      storyCount,
      invalidStoryCount: snapshot.invalidStoryIds.length,
      tombstoneCount: snapshot.tombstones.length,
    });
    await saveStorySnapshot(snapshot, viewerId);
    cursor = snapshot.cursor;
    hasMore = snapshot.hasMore;
  }
  storySyncLog('complete', { cursor });
}

const runStorySyncSingleFlight = createSingleFlight(performStorySync);

export function refreshStoriesNow(
  diagnosticAction?: ClientActionDiagnostic,
): Promise<void> {
  if (networkIsAvailable && !networkVerified) {
    scheduleConnectivityCheck();
    return Promise.resolve();
  }
  return syncStories(new AbortController().signal, diagnosticAction);
}

async function flushStoryOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !networkIsAvailable) return;
  for (const mutation of await getPendingStoryMutations()) {
    if (!networkIsAvailable || !accessToken || signal.aborted) return;
    if (mutation.nextAttemptAt > Date.now()) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, mutation.nextAttemptAt - Date.now());
      break;
    }
    try {
      if (mutation.action === 'view') {
        await storyApi.markViewed(mutation.storyId, accessToken);
      } else {
        await storyApi.delete(mutation.storyId, accessToken);
      }
      await completeStoryMutation(mutation);
    } catch (error) {
      if (signal.aborted) return;
      if (isResolvedStoryMutation(error)) {
        await completeStoryMutation(mutation);
        continue;
      }
      await retryStoryMutation(mutation);
      const delay = error instanceof ApiClientError && error.status === 429
        ? 60_000
        : storyRetryDelay(mutation.attempts);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, delay);
      if (__DEV__) {
        storySyncLog('outbox-retry', {
          action: mutation.action,
          status: error instanceof ApiClientError ? error.status : undefined,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
      } else if (!isTransientApiFailure(error)) {
        console.error('Une action sur une story n’a pas pu être synchronisée.', error);
      }
      break;
    }
  }
}

async function flushStoryPublishOutbox(signal: AbortSignal): Promise<void> {
  const token = accessToken;
  const userId = syncUserId;
  if (!token || !userId || !networkIsAvailable) return;
  const pending = await getStoryPublishOutbox(userId);
  for (const queued of pending) {
    if (!networkIsAvailable || signal.aborted || !accessToken) return;
    if (queued.status === 'failed') continue;

    const controller = new AbortController();
    const abortWithSync = () => controller.abort();
    signal.addEventListener('abort', abortWithSync, { once: true });
    uploadControllers.set(queued.id, controller);
    let item: StoryPublishOutboxItem = {
      ...queued,
      status: 'uploading',
      progress: 0,
      lastError: undefined,
    };
    let progressWrite = Promise.resolve();
    try {
      await saveStoryPublishOutbox(item);
      useSyncStore.getState().setUploadProgress(item.id, 0);
      if (item.story.sharedPostId) {
        const story = await storyApi.createSharedPost({
          postId: item.story.sharedPostId,
          caption: item.caption,
        }, token);
        await saveLocalPublishedStory(story);
        await removeStoryPublishOutbox(item.id);
        uploadControllers.delete(item.id);
        continue;
      }
      if (!item.media) throw new Error('Le média de la story est introuvable.');
      const source = item.media.type === 'photo'
        ? await getPendingImageSource(item.media.uri)
        : await getPendingVideoSource(item.media.uri);
      let thumbnailFile: Blob | undefined;
      if (item.media.type === 'video' && item.media.thumbnailUri) {
        const thumbnail = await getPendingImageSource(item.media.thumbnailUri);
        thumbnailFile = thumbnail.blob;
      }
      const story = await storyApi.createMedia({
        type: item.media.type,
        storyId: item.idempotencyKey,
        uri: source.uri,
        file: source.blob,
        thumbnailUri: item.media.thumbnailUri,
        thumbnailFile,
        contentType: item.media.contentType,
        size: source.size,
        width: item.media.width,
        height: item.media.height,
        caption: item.caption,
        durationSeconds: item.media.durationSeconds,
      }, token, (progress) => {
        useSyncStore.getState().setUploadProgress(item.id, progress);
        if (progress - item.progress < 2 && progress < 100) return;
        item = { ...item, progress, status: 'uploading' };
        progressWrite = progressWrite.then(() => saveStoryPublishOutbox(item)).catch((error: unknown) => {
          console.error('Impossible d’enregistrer la progression de l’envoi de story.', error);
        });
      }, undefined, controller.signal);
      await progressWrite;
      if (controller.signal.aborted) {
        const stillQueued = (await getStoryPublishOutbox(userId)).some((candidate) => candidate.id === item.id);
        if (stillQueued) {
          await saveStoryPublishOutbox({ ...item, status: 'queued', progress: 0 });
        }
        return;
      }
      await saveLocalPublishedStory(story);
      await removeStoryPublishOutbox(item.id);
    } catch (error) {
      await progressWrite;
      const stillQueued = (await getStoryPublishOutbox(userId)).find((candidate) => candidate.id === item.id);
      if (!stillQueued) continue;
      const attempts = item.attempts + 1;
      if (signal.aborted || controller.signal.aborted || !networkIsAvailable) {
        await saveStoryPublishOutbox({ ...item, status: 'queued', progress: 0, attempts });
        return;
      }
      if (isTransientApiFailure(error)) {
        const delay = storyRetryDelay(attempts);
        await saveStoryPublishOutbox({ ...item, status: 'queued', progress: 0, attempts });
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          wakeSync();
        }, delay);
        break;
      }
      await saveStoryPublishOutbox({
        ...item,
        status: 'failed',
        attempts,
        lastError: getApiErrorMessage(error, 'Échec de l’envoi. Réessaie.'),
      });
      console.error('Story upload failed and requires a retry.', error);
    } finally {
      signal.removeEventListener('abort', abortWithSync);
      uploadControllers.delete(queued.id);
      useSyncStore.getState().setUploadProgress(null, null);
    }
  }
}

function scheduleConnectivityCheck(delay = 1500): void {
  if (!networkIsAvailable || networkVerified || connectivityProbeTimer) return;
  const generation = networkCheckGeneration;
  connectivityProbeTimer = setTimeout(() => {
    connectivityProbeTimer = undefined;
    void probeApiConnectivity().then((reachable) => {
      if (generation !== networkCheckGeneration || !networkIsAvailable) return;
      networkVerified = reachable;
      if (reachable) {
        connectivityProbeAttempt = 0;
        storySyncLog('connectivity-verified');
        wakeSync();
        return;
      }
      connectivityProbeAttempt += 1;
      storySyncLog('connectivity-not-ready', { attempt: connectivityProbeAttempt });
      scheduleConnectivityCheck(storyRetryDelay(connectivityProbeAttempt));
    }).catch((error: unknown) => {
      if (generation !== networkCheckGeneration || !networkIsAvailable) return;
      connectivityProbeAttempt += 1;
      storySyncLog('connectivity-probe-error', {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      scheduleConnectivityCheck(storyRetryDelay(connectivityProbeAttempt));
    });
  }, delay);
}

export function wakeSync(): void {
  if (!networkIsAvailable) return;
  if (!networkVerified) {
    scheduleConnectivityCheck();
    return;
  }
  if (syncRetryTimer) clearTimeout(syncRetryTimer);
  syncRetryTimer = undefined;
  if (isSyncing) {
    syncRequestedWhileActive = true;
    return;
  }
  void runSync();
}

function scheduleSyncRetry(): void {
  if (!networkIsAvailable || !networkVerified || syncRetryTimer) return;
  const delay = storyRetryDelay(syncRetryAttempt);
  syncRetryAttempt += 1;
  syncRetryTimer = setTimeout(() => {
    syncRetryTimer = undefined;
    wakeSync();
  }, delay);
}

export function cancelQueuedUpload(messageId: string): void {
  uploadControllers.get(messageId)?.abort();
}

export async function stopOfflineSync(): Promise<void> {
  networkIsAvailable = false;
  networkVerified = false;
  networkCheckGeneration += 1;
  accessToken = undefined;
  syncUserId = undefined;
  activeSync = undefined;
  activeController?.abort();
  for (const controller of uploadControllers.values()) controller.abort();
  uploadControllers.clear();
  syncRequestedWhileActive = false;
  removeNetworkListener?.();
  removeNetworkListener = undefined;
  removeAppStateListener?.();
  removeAppStateListener = undefined;
  if (connectivityProbeTimer) clearTimeout(connectivityProbeTimer);
  connectivityProbeTimer = undefined;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
  if (syncRetryTimer) clearTimeout(syncRetryTimer);
  syncRetryTimer = undefined;
  if (networkIndicatorTimer) clearTimeout(networkIndicatorTimer);
  networkIndicatorTimer = undefined;
  while (isSyncing || isFlushingOutbox) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  await initializationPromise;
}

async function runSync(): Promise<void> {
  if (!accessToken || !networkIsAvailable || !networkVerified || isSyncing) return;
  isSyncing = true;
  const controller = new AbortController();
  activeController = controller;
  useSyncStore.getState().setSyncing(true);
  let completed = false;
  try {
    await flushReportOutbox(controller.signal);
    await flushPostOutbox(controller.signal);
    await flushStoryOutbox(controller.signal);
    await flushStoryPublishOutbox(controller.signal);
    await flushDeletionOutbox(controller.signal);
    await flushConversationMutationOutbox(controller.signal);
    let cursor = await getSyncCursor();
    let hasMore = true;
    while (hasMore && networkIsAvailable) {
      const page = await syncApi.changes(accessToken, cursor, controller.signal);
      if (controller.signal.aborted) break;
      await applySyncEvents(page.events);
      const currentUser = useAuthStore.getState().user;
      if (currentUser) {
        const profileUpdate = page.events.find(
          (event) => event.entity === 'user' && event.data.id === currentUser.id,
        );
        if (profileUpdate?.entity === 'user') {
          useAuthStore.getState().updateUser({
            ...currentUser,
            username: profileUpdate.data.username,
            displayName: profileUpdate.data.displayName,
            isVerified: profileUpdate.data.isVerified,
            avatarUrl: profileUpdate.data.avatarUrl,
            language: profileUpdate.data.language,
          });
        }
      }
      await advanceSyncCursor(page.nextCursor);
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }
    if (networkIsAvailable && !controller.signal.aborted) {
      await syncStories(controller.signal);
    }
    if (!hasMore && networkIsAvailable && !controller.signal.aborted) {
      const synchronizedAt = new Date().toISOString();
      await setLastSyncAt(synchronizedAt);
      useSyncStore.getState().setLastSyncedAt(synchronizedAt);
    }
    await flushOutbox(controller.signal);
    completed = true;
  } catch (error) {
    if (!controller.signal.aborted) {
      if (__DEV__) {
        storySyncLog('sync-retry-scheduled', {
          status: error instanceof ApiClientError ? error.status : undefined,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
      } else if (!isTransientApiFailure(error)) {
        console.error('La synchronisation locale a échoué.', error);
      }
      await flushOutbox(controller.signal);
      if (!handleExpiredSession(error)) scheduleSyncRetry();
    }
  } finally {
    if (completed) syncRetryAttempt = 0;
    isSyncing = false;
    if (activeController === controller) activeController = undefined;
    useSyncStore.getState().setSyncing(false);
    if (syncRequestedWhileActive && networkIsAvailable) {
      syncRequestedWhileActive = false;
      void runSync();
    }
  }
}

async function flushPostOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !syncUserId || !networkIsAvailable) return;
  for (const item of await getPostOutbox(syncUserId)) {
    if (!networkIsAvailable || signal.aborted) return;
    if (item.nextAttemptAt > Date.now()) continue;
    const controller = new AbortController();
    const abortWithSync = () => controller.abort();
    signal.addEventListener('abort', abortWithSync, { once: true });
    uploadControllers.set(item.id, controller);
    try {
      if (item.kind === 'create') {
        let mediaId: string | null = null;
        if (item.media) {
          useSyncStore.getState().setUploadProgress(item.id, 0);
          let sourceUri = item.media.uri;
          let sourceBlob: Blob | undefined;
          if (item.media.type === 'image') {
            const source = await getPendingImageSource(item.media.uri);
            sourceUri = source.uri;
            sourceBlob = source.blob;
          } else {
            const source = await getPendingVideoSource(item.media.uri);
            sourceUri = source.uri;
            sourceBlob = source.blob;
          }
          useSyncStore.getState().setUploadProgress(item.id, 5);
          const prepared = await preparePostMedia(
            { ...item.media, uri: sourceUri },
            sourceBlob,
            { signal: controller.signal },
          );
          try {
            useSyncStore.getState().setUploadProgress(item.id, 10);
            if (controller.signal.aborted) throw new Error('L’envoi du post a été interrompu.');
            let thumbnailUri = item.media.thumbnailUri;
            let thumbnailBlob: Blob | undefined;
            if (thumbnailUri) {
              const thumbnail = await getPendingImageSource(thumbnailUri);
              thumbnailUri = thumbnail.uri;
              thumbnailBlob = thumbnail.blob;
            }
            console.info('[post-media]', {
              mediaType: item.media.type,
              bytesBefore: prepared.originalSize,
              bytesAfter: prepared.size,
              compressed: prepared.compressed,
            });
            mediaId = await postsApi.uploadMedia({
              type: item.media.type,
              mimeType: prepared.mimeType,
              size: prepared.size,
              width: prepared.width,
              height: prepared.height,
              durationSeconds: item.media.durationSeconds,
              uri: prepared.uri,
              blob: prepared.blob,
              thumbnailUri,
              thumbnailBlob,
            }, accessToken, (progress) => useSyncStore.getState().setUploadProgress(
              item.id,
              10 + Math.round(progress * 0.9),
            ));
          } finally {
            if (prepared.compressed && prepared.uri !== item.media.uri && prepared.uri.startsWith('file:')) {
              const temporary = new ExpoFile(prepared.uri);
              if (temporary.exists) temporary.delete();
            }
            if (prepared.compressed && prepared.uri.startsWith('blob:')) URL.revokeObjectURL(prepared.uri);
          }
        }
        const result = await postsApi.create({
          body: item.body ?? '',
          caption: item.caption ?? '',
          mediaId,
          idempotencyKey: item.idempotencyKey,
        }, accessToken);
        await saveCachedPost(syncUserId, result.post);
        await Promise.all(result.post.media.flatMap((media) => {
          const key = `post:${result.post.id}:${media.id}`;
          return [
            cacheMedia(key, media.url, `${media.id}.${media.type === 'video' ? 'mp4' : 'jpg'}`)
              .catch((error: unknown) => console.warn('Post media could not be cached after sync.', error)),
            ...(media.thumbnailUrl
              ? [cacheMedia(`${key}:thumb`, media.thumbnailUrl, `${media.id}-thumb.jpg`)
                  .catch((error: unknown) => console.warn('Post thumbnail could not be cached after sync.', error))]
              : []),
          ];
        }));
        if (item.media?.type === 'image') await removePendingImage(item.media.uri);
        if (item.media?.type === 'video') {
          await removePendingVideo({
            uri: item.media.uri,
            thumbnailUri: item.media.thumbnailUri ?? '',
            mimeType: item.media.mimeType as 'video/mp4' | 'video/quicktime' | 'video/webm',
            fileName: 'post-video',
            size: item.media.size,
            width: item.media.width,
            height: item.media.height,
            durationSeconds: item.media.durationSeconds ?? 1,
          });
        }
      } else if (item.kind === 'like' && item.postId) {
        const result = await postsApi.like(item.postId, Boolean(item.liked), accessToken);
        const cached = await getCachedPosts(syncUserId);
        const post = cached.find((candidate) => candidate.id === item.postId);
        if (post) await saveCachedPost(syncUserId, {
          ...post,
          isLiked: result.liked,
          likeCount: result.likeCount,
        });
      } else if (item.kind === 'comment' && item.postId && item.body) {
        const result = await postsApi.addComment(item.postId, item.body, item.idempotencyKey, accessToken);
        const cachedComments = await getCachedPostComments(syncUserId, item.postId);
        const remaining = cachedComments.filter((comment) => comment.id !== item.id);
        await saveCachedPostComments(syncUserId, item.postId, [...remaining, result.comment]);
      } else if (item.kind === 'share' && item.postId) {
        const repost = await postsApi.share(item.postId, {
          comment: item.body ?? '',
          idempotencyKey: item.idempotencyKey,
        }, accessToken);
        await saveCachedPost(syncUserId, repost);
      } else if (item.kind === 'delete' && item.postId) {
        await postsApi.delete(item.postId, accessToken, item.idempotencyKey);
        const cached = await getCachedPosts(syncUserId);
        const removed = await retainCachedPosts(syncUserId, cached.filter((post) => post.id !== item.postId).map((post) => post.id));
        await removeCachedMedia(removed.flatMap((post) => post.media.flatMap((media) => {
          const key = `post:${post.id}:${media.id}`;
          return [key, `${key}:thumb`];
        })));
      }
      await removePostOutboxItem(item.id);
    } catch (error) {
      const attempts = item.attempts + 1;
      const delay = Math.min(1000 * 2 ** Math.min(attempts - 1, 8), 5 * 60_000);
      const retryAt = isTransientApiFailure(error) ? Date.now() + delay : 0;
      await enqueuePostOperation({
        ...item,
        attempts,
        nextAttemptAt: retryAt,
        lastError: getApiErrorMessage(error, 'Impossible de synchroniser le post.'),
      });
      if (retryAt) {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          wakeSync();
        }, delay);
      }
      console.warn('Post synchronization failed.', error);
      if (!retryAt) break;
    } finally {
      signal.removeEventListener('abort', abortWithSync);
      uploadControllers.delete(item.id);
      useSyncStore.getState().setUploadProgress(null, null);
    }
  }
}

async function flushConversationMutationOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !networkIsAvailable) return;
  const pending = await getPendingConversationMutations();
  const completedBatches = new Set<string>();
  for (const mutation of pending) {
    if (!networkIsAvailable || !accessToken || signal.aborted) return;
    const batch = mutation.batchId
      ? pending.filter((item) => item.batchId === mutation.batchId)
      : [mutation];
    if (mutation.batchId) {
      if (completedBatches.has(mutation.batchId)) continue;
      completedBatches.add(mutation.batchId);
    }
    if (mutation.nextAttemptAt > Date.now()) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, mutation.nextAttemptAt - Date.now());
      break;
    }
    try {
      if (mutation.batchId) {
        const response = await conversationApi.updateStateBulk(
          batch.map((item) => item.conversationId),
          mutation.kind === 'delete' ? { deleted: true } : mutation.state,
          accessToken,
        );
        const statesById = new Map(response.states.map((item) => [item.conversationId, item.state]));
        if (statesById.size !== batch.length) {
          throw new Error('Le serveur n’a pas renvoyé tous les états des discussions sélectionnées.');
        }
        await completeConversationMutations(batch.map((item) => item.id));
        for (const item of batch) {
          const serverState = statesById.get(item.conversationId);
          const conversation = await getLocalConversation(item.conversationId);
          if (!serverState || !conversation) continue;
          await saveServerConversation({
            ...conversation,
            isArchived: serverState.archived,
            archivedAt: serverState.archived ? conversation.archivedAt : null,
            isPinned: serverState.pinned,
            pinnedAt: serverState.pinnedAt,
            isMuted: serverState.mutedUntil !== null
              && (serverState.mutedUntil === 0
                || serverState.mutedUntil > Math.floor(Date.now() / 1000)),
            mutedUntil: serverState.mutedUntil,
            isDeleted: serverState.deletedAt !== null,
            deletedAt: serverState.deletedAt,
            clearedBeforeSeq: serverState.clearedBeforeSeq,
          });
        }
        continue;
      }
      if (mutation.kind === 'delete') {
        const response = await conversationApi.deleteConversation(
          mutation.conversationId,
          accessToken,
          mutation.optimistic.clearedBeforeSeq,
        );
        await completeConversationMutation(mutation.id);
        const conversation = await getLocalConversation(mutation.conversationId);
        if (conversation) {
          await saveServerConversation({
            ...conversation,
            isArchived: response.state.archived,
            isPinned: response.state.pinned,
            pinnedAt: response.state.pinnedAt,
            isMuted: response.state.mutedUntil !== null
              && (response.state.mutedUntil === 0
                || response.state.mutedUntil > Math.floor(Date.now() / 1000)),
            mutedUntil: response.state.mutedUntil,
            isDeleted: response.state.deletedAt !== null,
            deletedAt: response.state.deletedAt,
            clearedBeforeSeq: response.state.clearedBeforeSeq,
          });
        }
        continue;
      } else {
        const response = await conversationApi.updateState(
          mutation.conversationId,
          mutation.state,
          accessToken,
        );
        await completeConversationMutation(mutation.id);
        const conversation = await getLocalConversation(mutation.conversationId);
        if (conversation) {
          await saveServerConversation({
            ...conversation,
            isArchived: response.state.archived,
            archivedAt: response.state.archived ? conversation.archivedAt : null,
            isPinned: response.state.pinned,
            pinnedAt: response.state.pinnedAt,
            isMuted: response.state.mutedUntil !== null
              && (response.state.mutedUntil === 0
                || response.state.mutedUntil > Math.floor(Date.now() / 1000)),
            mutedUntil: response.state.mutedUntil,
            isDeleted: response.state.deletedAt !== null,
            deletedAt: response.state.deletedAt,
            clearedBeforeSeq: response.state.clearedBeforeSeq,
          });
        }
        continue;
      }
      await completeConversationMutation(mutation.id);
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof ApiClientError ? error.status : undefined;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        for (const item of batch) await rollbackConversationMutation(item);
        notifyConversationMutationFailure(mutation.conversationId, getApiErrorMessage(
          error,
          'La modification de cette discussion a été refusée.',
        ));
        continue;
      }
      const attempts = mutation.attempts + 1;
      if (attempts >= maximumAttempts) {
        for (const item of batch) await rollbackConversationMutation(item);
        notifyConversationMutationFailure(
          mutation.conversationId,
          'La modification de cette discussion a échoué après plusieurs tentatives.',
        );
        console.error('Une modification de discussion a échoué après plusieurs tentatives.', error);
        continue;
      }
      const delay = Math.min(1000 * 2 ** Math.min(attempts - 1, 8), 5 * 60_000);
      for (const item of batch) {
        await retryConversationMutation({
          ...item,
          attempts,
          nextAttemptAt: Date.now() + delay,
        });
      }
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, delay);
      console.warn('Modification de discussion reportée ; elle sera synchronisée automatiquement.', error);
      break;
    }
  }
}

async function flushDeletionOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !networkIsAvailable) return;
  for (const item of await getPendingMessageDeletions()) {
    if (!networkIsAvailable || !accessToken || signal.aborted) return;
    if (item.nextAttemptAt > Date.now()) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, item.nextAttemptAt - Date.now());
      break;
    }
    try {
      const response = await conversationApi.deleteMessages(
        item.conversationId,
        item.messageIds,
        item.scope,
        accessToken,
      );
      const refusedIds = new Set(response.refused.map((refusal) => refusal.id));
      const refusedMessages = item.messages.filter((message) => refusedIds.has(message.id));
      const acceptedMessages = item.messages.filter((message) => !refusedIds.has(message.id));
      await completeMessageDeletion({ ...item, messages: acceptedMessages });
      if (refusedMessages.length) {
        await rollbackMessageDeletion({ ...item, messages: refusedMessages });
        const reasons = new Set(response.refused.map((refusal) => refusal.reason));
        notifyMessageDeletionFailure(
          item.conversationId,
          reasons.has('DELETE_WINDOW_EXPIRED')
            ? 'Certains messages ont dépassé le délai de suppression pour tous.'
            : 'Certains messages n’ont pas pu être supprimés avec cette portée.',
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof ApiClientError ? error.status : undefined;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        await rollbackMessageDeletion(item);
        notifyMessageDeletionFailure(
          item.conversationId,
          error instanceof ApiClientError ? error.message : 'La suppression a été refusée.',
        );
        continue;
      }
      const attempts = item.attempts + 1;
      const delay = Math.min(1000 * 2 ** Math.min(attempts - 1, 8), 5 * 60_000);
      await retryMessageDeletion({
        ...item,
        attempts,
        nextAttemptAt: Date.now() + delay,
      });
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, delay);
      console.warn('Suppression reportée ; elle sera synchronisée au retour du réseau.', error);
      break;
    }
  }
}

async function flushReportOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !syncUserId || !networkIsAvailable) return;
  for (const item of await getReportOutbox(syncUserId)) {
    if (!networkIsAvailable || signal.aborted) return;
    if (item.nextAttemptAt > Date.now()) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, item.nextAttemptAt - Date.now());
      continue;
    }
    try {
      await reportsApi.create(item.submission, accessToken);
      if (item.submission.blockAfter && item.submission.targetType === 'user') {
        await blocksApi.block(item.submission.targetId, accessToken);
      }
      await removeReportOutboxItem(item.id);
    } catch (error) {
      if (handleExpiredSession(error)) return;
      const attempts = item.attempts + 1;
      const delay = Math.min(1000 * 2 ** Math.min(attempts - 1, 10), 60 * 60_000);
      await enqueueReport({
        ...item,
        attempts,
        nextAttemptAt: Date.now() + delay,
      });
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeSync();
      }, delay);
      console.warn('Report transmission is deferred until a retry.', error);
      break;
    }
  }
}

async function flushOutbox(signal: AbortSignal): Promise<void> {
  if (!accessToken || !networkIsAvailable || isFlushingOutbox) return;
  isFlushingOutbox = true;
  try {
    for (const item of await getOutbox()) {
      if (!networkIsAvailable || !accessToken) break;
      if (item.nextAttemptAt > Date.now()) break;
      await updateQueuedMessage(item, 'sending');
      const uploadController = new AbortController();
      const abortWithSync = () => uploadController.abort();
      signal.addEventListener('abort', abortWithSync, { once: true });
      uploadControllers.set(item.id, uploadController);
      if (item.pendingAudio || item.pendingImages?.length || item.pendingVideo || item.pendingDocument) {
        useSyncStore.getState().setUploadProgress(item.id, 0);
      }
      try {
        const mediaIds: string[] = [];
        if (item.pendingAudio) {
          const source = await getPendingAudioSource(item.pendingAudio.uri);
          mediaIds.push(await conversationApi.uploadAudio(
            item.conversationId,
            {
              ...item.pendingAudio,
              uri: source.uri,
              ...(source.blob ? { blob: source.blob } : {}),
            },
            accessToken,
            uploadController.signal,
            (progress) => useSyncStore.getState().setUploadProgress(item.id, progress),
          ));
        }
        const pendingImages = item.pendingImages ?? [];
        for (const [index, image] of pendingImages.entries()) {
          const source = await getPendingImageSource(image.uri);
          mediaIds.push(await conversationApi.uploadImage(
            item.conversationId,
            {
              ...image,
              uri: source.uri,
              caption: item.text,
              ...(source.blob ? { blob: source.blob } : {}),
            },
            accessToken,
            uploadController.signal,
            (progress) => useSyncStore.getState().setUploadProgress(
              item.id,
              Math.round((index * 100 + progress) / pendingImages.length),
            ),
          ));
        }
        if (item.pendingVideo) {
          const source = await getPendingVideoSource(item.pendingVideo.uri);
          const thumbnail = await getPendingImageSource(item.pendingVideo.thumbnailUri);
          const mediaId = await conversationApi.uploadVideo(
            item.conversationId,
            {
              ...item.pendingVideo,
              uri: source.uri,
              size: source.size,
              caption: item.text,
              ...(source.blob ? { blob: source.blob } : {}),
              thumbnailUri: thumbnail.uri,
              ...(thumbnail.blob ? { thumbnailBlob: thumbnail.blob } : {}),
            },
            accessToken,
            uploadController.signal,
            (progress) => useSyncStore.getState().setUploadProgress(item.id, progress),
          );
          mediaIds.push(mediaId);
          try {
            await cacheLocalMedia(`video-thumb:${mediaId}`, item.pendingVideo.thumbnailUri);
          } catch (error) {
            console.warn('La vidéo est envoyée, mais sa miniature ne peut pas être conservée localement.', error);
          }
        }
        if (item.pendingDocument) {
          const source = await getPendingDocumentSource(item.pendingDocument.uri);
          mediaIds.push(await conversationApi.uploadDocument(
            item.conversationId,
            {
              ...item.pendingDocument,
              uri: source.uri,
              size: source.size,
              caption: item.text,
              ...(source.blob ? { blob: source.blob } : {}),
            },
            accessToken,
            uploadController.signal,
            (progress) => useSyncStore.getState().setUploadProgress(item.id, progress),
          ));
        }
        const realtimeMessage = syncUserId && !mediaIds.length && !item.replyToId && item.text.trim()
          ? await realtimeMessageSender?.(
              syncUserId,
              item.conversationId,
              item.id,
              item.text,
            )
          : null;
        const serverMessage = realtimeMessage ?? await conversationApi.sendMessage(
          item.conversationId,
          {
            clientMessageId: item.id,
            text: item.text,
            ...(mediaIds.length
              ? {
                  type: item.pendingAudio
                    ? 'audio' as const
                    : item.pendingVideo
                      ? 'video' as const
                      : item.pendingDocument
                        ? 'document' as const
                        : mediaIds.length > 1 ? 'album' as const : 'image' as const,
                  mediaIds,
                }
              : {}),
            ...(item.replyToId ? { replyToId: item.replyToId } : {}),
          },
          accessToken,
          uploadController.signal,
        );
        await acknowledgeQueuedMessage(item.id, serverMessage, mediaIds);
      } catch (error) {
        if (signal.aborted) break;
        if (uploadController.signal.aborted) {
          await updateQueuedMessage(item, 'failed');
          break;
        }
        const attempts = item.attempts + 1;
        if (attempts >= maximumAttempts) {
          await updateQueuedMessage({ ...item, attempts }, 'failed');
          console.error('Un message reste en échec après plusieurs tentatives.', error);
          continue;
        }
        const delay = Math.min(1000 * 2 ** (attempts - 1), 5 * 60_000);
        await updateQueuedMessage(
          { ...item, attempts, nextAttemptAt: Date.now() + delay },
          'sending',
        );
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          wakeSync();
        }, delay);
        console.warn('Envoi reporté ; le message reste dans la file locale.', error);
        break;
      } finally {
        signal.removeEventListener('abort', abortWithSync);
        if (uploadControllers.get(item.id) === uploadController) uploadControllers.delete(item.id);
        if (useSyncStore.getState().uploadingMessageId === item.id) {
          useSyncStore.getState().setUploadProgress(null, null);
        }
      }
    }
  } finally {
    isFlushingOutbox = false;
  }
}

export function startOfflineSync(token: string, user: AuthUser): () => void {
  accessToken = token;
  syncUserId = user.id;
  networkVerified = false;
  networkCheckGeneration += 1;
  useSyncStore.getState().setOnline(null);
  initializationPromise = Promise.all([
    storeLocalUser(user),
    import('./localDatabase').then(({ getLastSyncAt }) => getLastSyncAt()),
  ]).then(([, lastSyncedAt]) => {
    if (lastSyncedAt) useSyncStore.getState().setLastSyncedAt(lastSyncedAt);
  }).catch((error: unknown) => {
    console.error('Impossible d’initialiser les données locales du compte.', error);
  });

  let mounted = true;
  const updateNetwork = (state: Network.NetworkState) => {
    if (!mounted) return;
    const wasAvailable = networkIsAvailable;
    networkIsAvailable = state.isConnected === true && state.isInternetReachable !== false;
    if (networkIndicatorTimer) clearTimeout(networkIndicatorTimer);
    networkIndicatorTimer = undefined;
    if (networkIsAvailable) {
      useSyncStore.getState().setOnline(true);
      if (!networkVerified) scheduleConnectivityCheck();
    } else {
      networkVerified = false;
      networkCheckGeneration += 1;
      if (connectivityProbeTimer) clearTimeout(connectivityProbeTimer);
      connectivityProbeTimer = undefined;
      activeController?.abort();
      networkIndicatorTimer = setTimeout(() => {
        networkIndicatorTimer = undefined;
        if (mounted && !networkIsAvailable) useSyncStore.getState().setOnline(false);
      }, 1500);
    }
    if (networkIsAvailable && !wasAvailable) scheduleConnectivityCheck();
  };
  void Network.getNetworkStateAsync().then(updateNetwork).catch((error: unknown) => {
    console.warn('Impossible de vérifier la connexion réseau.', error);
  });
  const subscription = Network.addNetworkStateListener(updateNetwork);
  removeNetworkListener = () => subscription.remove();
  const appStateSubscription = AppState.addEventListener('change', (state) => {
    if (state !== 'active' || !mounted || !networkIsAvailable) return;
    networkVerified = false;
    networkCheckGeneration += 1;
    if (connectivityProbeTimer) clearTimeout(connectivityProbeTimer);
    connectivityProbeTimer = undefined;
    activeController?.abort();
    scheduleConnectivityCheck();
  });
  removeAppStateListener = () => appStateSubscription.remove();
  activeSync = runSync;
  return () => {
    mounted = false;
    void stopOfflineSync();
    useSyncStore.getState().setOnline(false);
    useSyncStore.getState().setSyncing(false);
  };
}
