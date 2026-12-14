import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import type {
  Conversation,
  ConversationMessage,
  ConversationSocketEvent,
  ConversationStatePatch,
  Post,
  PostComment,
  ReportSubmission,
  Story,
  StoryFeed,
  StoryGroup,
  StorySyncSnapshot,
} from '../api/client';
import { fetchSessionResource } from '../store/sessionLifecycle';
import {
  isVisibleInConversationFilter,
  sortGroupConversations,
  type LocalConversationFilter,
} from './conversationFilters';
import { buildStoryMergePlan } from './storySyncPolicy';
import { getQueuedMessageStatus } from './messageDelivery';

export type OutboxItem = {
  id: string;
  conversationId: string;
  text: string;
  replyToId?: string;
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
  pendingAudio?: {
    uri: string;
    durationSeconds: number;
    waveform: number[];
  };
  pendingImages?: PendingImage[];
  pendingVideo?: PendingVideo;
  pendingDocument?: PendingDocument;
};

export type PendingImage = {
  uri: string;
  mimeType: 'image/jpeg';
  fileName: string;
  size: number;
  width: number;
  height: number;
};

export type PendingVideo = {
  uri: string;
  thumbnailUri: string;
  mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm';
  fileName: string;
  size: number;
  width: number;
  height: number;
  durationSeconds: number;
};

export type PendingDocument = {
  uri: string;
  mimeType: string;
  fileName: string;
  size: number;
};

export type SyncEvent =
  | { cursor: number; entity: 'conversation'; action: 'upsert'; data: Conversation }
  | { cursor: number; entity: 'conversation'; action: 'delete'; data: { id: string } }
  | { cursor: number; entity: 'message'; action: 'upsert'; data: ConversationMessage }
  | {
      cursor: number;
      entity: 'message';
      action: 'delete';
      data: { id: string; conversationId: string };
    }
  | {
      cursor: number;
      entity: 'user';
      action: 'upsert';
      data: {
        id: string;
        username: string;
        displayName: string;
        avatarUrl: string | null;
        keepArchived: boolean;
        language: 'fr' | 'en';
      };
    };

export type PendingStoryMutation = {
  id: string;
  storyId: string;
  action: 'view' | 'delete';
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
};

export type StoryPublishOutboxItem = {
  id: string;
  userId: string;
  story: Story;
  media?: {
    type: 'photo' | 'video';
    uri: string;
    thumbnailUri?: string;
    fileName: string;
    contentType: string;
    size: number;
    width: number;
    height: number;
    durationSeconds: number;
  };
  caption: string;
  idempotencyKey: string;
  status: 'queued' | 'uploading' | 'failed';
  progress: number;
  attempts: number;
  createdAt: string;
  lastError?: string;
};

export type PostOutboxItem = {
  id: string;
  userId: string;
  kind: 'create' | 'like' | 'comment' | 'delete' | 'share';
  postId?: string;
  liked?: boolean;
  body?: string;
  caption?: string;
  idempotencyKey: string;
  media?: {
    type: 'image' | 'video';
    uri: string;
    mimeType: string;
    size: number;
    width: number;
    height: number;
    durationSeconds?: number;
    thumbnailUri?: string;
  };
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
};

export type ReportOutboxItem = {
  id: string;
  userId: string;
  submission: ReportSubmission;
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
};

type LocalConversation = Conversation & { avatarUrl: string | null };
export type PendingConversationMutation = {
  id: string;
  conversationId: string;
  batchId?: string;
  kind: 'state' | 'delete';
  state: ConversationStatePatch;
  previous: Conversation;
  optimistic: Conversation;
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
};

const databaseName = 'mboa-offline.db';
let sqlitePromise: Promise<SQLiteDatabase> | undefined;
let indexedDbPromise: Promise<IDBDatabase> | undefined;
const listeners = new Set<() => void>();
const deletionFailureListeners = new Set<(conversationId: string, message: string) => void>();
const objectUrls = new Set<string>();
const pendingAudioObjectUrls = new Map<string, string>();
const pendingImageObjectUrls = new Map<string, string>();
const pendingVideoObjectUrls = new Map<string, string>();
const localAudioPrefix = 'mboa-audio:';
const localImagePrefix = 'mboa-image:';
const localVideoPrefix = 'mboa-video:';
const localDocumentPrefix = 'mboa-document:';

function notifyChanged(): void {
  for (const listener of listeners) listener();
}

export function notifyLocalChanges(): void {
  notifyChanged();
}

export function subscribeLocalChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeMessageDeletionFailures(
  listener: (conversationId: string, message: string) => void,
): () => void {
  deletionFailureListeners.add(listener);
  return () => {
    deletionFailureListeners.delete(listener);
  };
}

export function notifyMessageDeletionFailure(conversationId: string, message: string): void {
  for (const listener of deletionFailureListeners) listener(conversationId, message);
}

async function getSqlite(): Promise<SQLiteDatabase> {
  if (!sqlitePromise) {
    sqlitePromise = (async () => {
      const database = await openDatabaseAsync(databaseName);
      await database.execAsync('PRAGMA foreign_keys = ON;');
      const version = await database.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      if ((version?.user_version ?? 0) < 1) {
        await database.withTransactionAsync(async () => {
          await database.execAsync(`
            CREATE TABLE conversations (
              id TEXT PRIMARY KEY NOT NULL,
              title TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              payload TEXT NOT NULL
            );
            CREATE INDEX conversations_updated_at ON conversations(updated_at DESC);
            CREATE TABLE messages (
              id TEXT PRIMARY KEY NOT NULL,
              conversation_id TEXT NOT NULL,
              sender_id TEXT NOT NULL,
              body TEXT NOT NULL,
              created_at TEXT NOT NULL,
              status TEXT NOT NULL CHECK(status IN ('sending', 'failed', 'sent', 'delivered', 'read')),
              payload TEXT NOT NULL
            );
            CREATE INDEX messages_conversation_created ON messages(conversation_id, created_at, id);
            CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);
            CREATE TABLE sync_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
            CREATE TABLE outbox (
              id TEXT PRIMARY KEY NOT NULL,
              conversation_id TEXT NOT NULL,
              payload TEXT NOT NULL,
              created_at TEXT NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0,
              next_attempt_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX outbox_order ON outbox(created_at, id);
            CREATE TABLE tombstones (
              id TEXT PRIMARY KEY NOT NULL,
              conversation_id TEXT NOT NULL,
              entity TEXT NOT NULL,
              deleted_at TEXT NOT NULL
            );
            PRAGMA user_version = 1;
          `);
        });
      }
      if ((version?.user_version ?? 0) < 2) {
        await database.execAsync(`
          CREATE TABLE media_cache (
            id TEXT PRIMARY KEY NOT NULL,
            source_url TEXT NOT NULL,
            local_uri TEXT NOT NULL,
            size INTEGER NOT NULL,
            cached_at TEXT NOT NULL
          );
          PRAGMA user_version = 2;
        `);
      }
      if ((version?.user_version ?? 0) < 3) {
        await database.execAsync(`
          CREATE TABLE deletion_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            conversation_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX deletion_outbox_order ON deletion_outbox(created_at, id);
          PRAGMA user_version = 3;
        `);
      }
      if ((version?.user_version ?? 0) < 4) {
        await database.execAsync(`
          CREATE TABLE conversation_state_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            conversation_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX conversation_state_outbox_order
            ON conversation_state_outbox(created_at, id);
          PRAGMA user_version = 4;
        `);
      }
      if ((version?.user_version ?? 0) < 5) {
        await database.execAsync(`
          CREATE TABLE stories (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            payload TEXT NOT NULL
          );
          CREATE INDEX stories_user_id ON stories(user_id);
          CREATE INDEX stories_expires_at ON stories(expires_at);
          CREATE TABLE story_authors (
            user_id TEXT PRIMARY KEY NOT NULL,
            sort_order INTEGER NOT NULL,
            payload TEXT NOT NULL
          );
          CREATE INDEX story_authors_order ON story_authors(sort_order);
          CREATE TABLE story_views (
            story_id TEXT NOT NULL,
            viewer_id TEXT NOT NULL,
            viewed_at TEXT NOT NULL,
            synced INTEGER NOT NULL DEFAULT 0 CHECK(synced IN (0, 1)),
            PRIMARY KEY (story_id, viewer_id)
          );
          CREATE TABLE story_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            story_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('view', 'delete')),
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX story_outbox_order ON story_outbox(created_at, id);
          PRAGMA user_version = 5;
        `);
      }
      if ((version?.user_version ?? 0) < 6) {
        await database.execAsync(`
          CREATE TABLE posts_cache (
            user_id TEXT NOT NULL,
            post_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (user_id, post_id)
          );
          CREATE INDEX posts_cache_feed ON posts_cache(user_id, created_at DESC, post_id DESC);
          CREATE TABLE post_comments_cache (
            user_id TEXT NOT NULL,
            post_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (user_id, post_id)
          );
          CREATE TABLE post_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('create', 'like', 'comment')),
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX post_outbox_order ON post_outbox(user_id, created_at, id);
          PRAGMA user_version = 6;
        `);
      }
      if ((version?.user_version ?? 0) < 7) {
        await database.execAsync(`
          CREATE TABLE story_publish_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'uploading', 'failed'))
          );
          CREATE INDEX story_publish_outbox_order ON story_publish_outbox(user_id, created_at, id);
          PRAGMA user_version = 7;
        `);
      }
      if ((version?.user_version ?? 0) < 8) {
        await database.execAsync(`
          CREATE TABLE post_outbox_next (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('create', 'like', 'comment', 'delete', 'share')),
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO post_outbox_next (id, user_id, kind, payload, created_at, attempts, next_attempt_at)
          SELECT id, user_id, kind, payload, created_at, attempts, next_attempt_at FROM post_outbox;
          DROP TABLE post_outbox;
          ALTER TABLE post_outbox_next RENAME TO post_outbox;
          CREATE INDEX post_outbox_order ON post_outbox(user_id, created_at, id);
          PRAGMA user_version = 8;
        `);
      }
      if ((version?.user_version ?? 0) < 9) {
        await database.execAsync(`
          CREATE TABLE notified_messages (
            message_id TEXT PRIMARY KEY NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE INDEX notified_messages_expiry ON notified_messages(expires_at);
          PRAGMA user_version = 9;
        `);
      }
      if ((version?.user_version ?? 0) < 10) {
        await database.execAsync(`
          CREATE TABLE report_outbox (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX report_outbox_order ON report_outbox(user_id, created_at, id);
          PRAGMA user_version = 10;
        `);
      }
      return database;
    })().catch((error: unknown) => {
      sqlitePromise = undefined;
      throw error;
    });
  }
  return sqlitePromise;
}

export async function claimNotifiedMessage(messageId: string): Promise<boolean> {
  const database = await getSqlite();
  const now = Date.now();
  let claimed = false;
  await database.withTransactionAsync(async () => {
    await database.runAsync('DELETE FROM notified_messages WHERE expires_at <= ?', now);
    const result = await database.runAsync(
      'INSERT OR IGNORE INTO notified_messages (message_id, expires_at) VALUES (?, ?)',
      messageId,
      now + 7 * 24 * 60 * 60 * 1000,
    );
    claimed = result.changes > 0;
  });
  return claimed;
}

function openIndexedDb(): Promise<IDBDatabase> {
  if (!indexedDbPromise) {
    indexedDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 9);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains('conversations')) {
          const conversations = database.createObjectStore('conversations', { keyPath: 'id' });
          conversations.createIndex('updatedAt', 'updatedAt');
        }
        if (!database.objectStoreNames.contains('messages')) {
          const messages = database.createObjectStore('messages', { keyPath: 'id' });
          messages.createIndex('conversationId', 'conversationId');
          messages.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('users')) database.createObjectStore('users', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('sync_state')) database.createObjectStore('sync_state', { keyPath: 'key' });
        if (!database.objectStoreNames.contains('outbox')) {
          const outbox = database.createObjectStore('outbox', { keyPath: 'id' });
          outbox.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('deletion_outbox')) {
          const deletions = database.createObjectStore('deletion_outbox', { keyPath: 'id' });
          deletions.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('conversation_state_outbox')) {
          const mutations = database.createObjectStore('conversation_state_outbox', { keyPath: 'id' });
          mutations.createIndex('createdAt', 'createdAt');
          mutations.createIndex('conversationId', 'conversationId');
        }
        if (!database.objectStoreNames.contains('tombstones')) database.createObjectStore('tombstones', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('media_cache')) database.createObjectStore('media_cache', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('pending_media')) database.createObjectStore('pending_media', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('stories')) {
          const stories = database.createObjectStore('stories', { keyPath: 'id' });
          stories.createIndex('userId', 'userId');
          stories.createIndex('expiresAt', 'expiresAt');
        }
        if (!database.objectStoreNames.contains('story_authors')) {
          const authors = database.createObjectStore('story_authors', { keyPath: 'userId' });
          authors.createIndex('sortOrder', 'sortOrder');
        }
        if (!database.objectStoreNames.contains('story_views')) database.createObjectStore('story_views', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('story_outbox')) {
          const storyOutbox = database.createObjectStore('story_outbox', { keyPath: 'id' });
          storyOutbox.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('story_publish_outbox')) {
          const storyPublishOutbox = database.createObjectStore('story_publish_outbox', { keyPath: 'id' });
          storyPublishOutbox.createIndex('userId', 'userId');
          storyPublishOutbox.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('posts_cache')) {
          const posts = database.createObjectStore('posts_cache', { keyPath: 'id' });
          posts.createIndex('userId', 'userId');
          posts.createIndex('feedOrder', ['userId', 'createdAt', 'postId']);
        }
        if (!database.objectStoreNames.contains('post_comments_cache')) {
          const comments = database.createObjectStore('post_comments_cache', { keyPath: 'id' });
          comments.createIndex('userId', 'userId');
        }
        if (!database.objectStoreNames.contains('post_outbox')) {
          const postOutbox = database.createObjectStore('post_outbox', { keyPath: 'id' });
          postOutbox.createIndex('userId', 'userId');
          postOutbox.createIndex('createdAt', 'createdAt');
        }
        if (!database.objectStoreNames.contains('report_outbox')) {
          const reportOutbox = database.createObjectStore('report_outbox', { keyPath: 'id' });
          reportOutbox.createIndex('userId', 'userId');
          reportOutbox.createIndex('createdAt', 'createdAt');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Impossible d’ouvrir la base locale.'));
      request.onblocked = () => reject(new Error('La mise à niveau de la base locale est bloquée par un autre onglet.'));
    }).catch((error: unknown) => {
      indexedDbPromise = undefined;
      throw error;
    });
  }
  return indexedDbPromise ?? Promise.reject(new Error('La base IndexedDB n’a pas pu être initialisée.'));
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('La base locale a refusé une opération.'));
  });
}

async function getCursor(): Promise<number> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const record = await database.getFirstAsync<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'cursor'",
    );
    return Number(record?.value ?? 0);
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readonly');
  const record = await requestResult<{ key: string; value: number } | undefined>(
    transaction.objectStore('sync_state').get('cursor'),
  );
  return record?.value ?? 0;
}

async function setCursor(cursor: number): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      "INSERT INTO sync_state(key, value) VALUES('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(cursor),
    );
    return;
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readwrite');
  transaction.objectStore('sync_state').put({ key: 'cursor', value: cursor });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le curseur local.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement du curseur local a été annulé.'));
  });
}

async function upsertMessage(message: ConversationMessage, ignoreTombstone = false): Promise<void> {
  const conversation = await getLocalConversation(message.conversationId);
  if (conversation && message.seq !== undefined && message.seq <= conversation.clearedBeforeSeq) return;
  const statusRank: Record<ConversationMessage['status'], number> = {
    sending: 0,
    failed: 0,
    sent: 1,
    delivered: 2,
    read: 3,
  };
  const mergeStatus = (
    incoming: ConversationMessage,
    existingStatus: string | undefined,
  ): ConversationMessage => {
    if (
      existingStatus === 'sending' ||
      existingStatus === 'failed' ||
      existingStatus === 'sent' ||
      existingStatus === 'delivered' ||
      existingStatus === 'read'
    ) {
      return statusRank[existingStatus] > statusRank[incoming.status]
        ? { ...incoming, status: existingStatus }
        : incoming;
    }
    return incoming;
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    if (!ignoreTombstone && !message.deletedForAll) {
      const tombstone = await database.getFirstAsync<{ id: string }>(
        'SELECT id FROM tombstones WHERE id = ? AND conversation_id = ? LIMIT 1',
        message.id,
        message.conversationId,
      );
      if (tombstone) return;
    }
    const existing = await database.getFirstAsync<{ status: string }>(
      'SELECT status FROM messages WHERE id = ? LIMIT 1',
      message.id,
    );
    const savedMessage = mergeStatus(message, existing?.status);
    await database.runAsync(
      `INSERT INTO messages(id, conversation_id, sender_id, body, created_at, status, payload)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         conversation_id=excluded.conversation_id, sender_id=excluded.sender_id,
         body=excluded.body, created_at=excluded.created_at, status=excluded.status,
         payload=excluded.payload`,
      savedMessage.id,
      savedMessage.conversationId,
      savedMessage.senderId,
      savedMessage.text,
      savedMessage.createdAt,
      savedMessage.status,
      JSON.stringify(savedMessage),
    );
    return;
  }
  const database = await openIndexedDb();
  if (!ignoreTombstone && !message.deletedForAll) {
    const tombstone = await requestResult<{ id: string } | undefined>(
      database.transaction('tombstones', 'readonly').objectStore('tombstones').get(message.id),
    );
    if (tombstone) return;
  }
  const existing = await requestResult<ConversationMessage | undefined>(
    database.transaction('messages', 'readonly').objectStore('messages').get(message.id),
  );
  const savedMessage = mergeStatus(message, existing?.status);
  const transaction = database.transaction('messages', 'readwrite');
  transaction.objectStore('messages').put(savedMessage);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le message local.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement du message local a été annulé.'));
  });
}

function normalizeLocalConversation(conversation: Conversation): Conversation {
  return {
    ...conversation,
    isArchived: conversation.isArchived ?? false,
    isDeleted: conversation.isDeleted ?? false,
    archivedAt: conversation.archivedAt ?? null,
    deletedAt: conversation.deletedAt ?? null,
    clearedBeforeAt: conversation.clearedBeforeAt ?? null,
    clearedBeforeSeq: conversation.clearedBeforeSeq ?? 0,
    lastMessageSeq: conversation.lastMessageSeq ?? 0,
    mutedUntil: conversation.mutedUntil ?? null,
  };
}

function sortConversations(conversations: Conversation[]): Conversation[] {
  return conversations.sort((first, second) =>
    Number(second.isPinned) - Number(first.isPinned)
      || (first.isPinned && second.isPinned
        ? (first.pinnedAt ?? '').localeCompare(second.pinnedAt ?? '')
        : 0)
      || second.updatedAt.localeCompare(first.updatedAt)
      || second.id.localeCompare(first.id));
}

export async function getLocalConversations(
  filter: LocalConversationFilter = 'main',
): Promise<Conversation[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM conversations',
    );
    const conversations = rows
      .map((row) => normalizeLocalConversation(JSON.parse(row.payload) as Conversation))
      .filter((conversation) => isVisibleInConversationFilter(conversation, filter));
    return filter === 'groups'
      ? sortGroupConversations(conversations)
      : sortConversations(conversations);
  }
  const database = await openIndexedDb();
  const records = await requestResult<Conversation[]>(
    database.transaction('conversations', 'readonly').objectStore('conversations').getAll(),
  );
  const conversations = records
    .map(normalizeLocalConversation)
    .filter((conversation) => isVisibleInConversationFilter(conversation, filter));
  return filter === 'groups'
    ? sortGroupConversations(conversations)
    : sortConversations(conversations);
}

export async function getLocalConversation(id: string): Promise<Conversation | undefined> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ payload: string }>(
      'SELECT payload FROM conversations WHERE id = ?',
      id,
    );
    return row ? normalizeLocalConversation(JSON.parse(row.payload) as Conversation) : undefined;
  }
  const database = await openIndexedDb();
  const conversation = await requestResult<Conversation | undefined>(
    database.transaction('conversations', 'readonly').objectStore('conversations').get(id),
  );
  return conversation ? normalizeLocalConversation(conversation) : undefined;
}

async function hasLocalMessage(id: string): Promise<boolean> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ id: string }>(
      'SELECT id FROM messages WHERE id = ?',
      id,
    );
    return Boolean(row);
  }
  const database = await openIndexedDb();
  const row = await requestResult<ConversationMessage | undefined>(
    database.transaction('messages', 'readonly').objectStore('messages').get(id),
  );
  return Boolean(row);
}

export async function getLocalMessages(conversationId: string): Promise<ConversationMessage[]> {
  let messages: ConversationMessage[];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM messages WHERE conversation_id = ? ORDER BY created_at, id',
      conversationId,
    );
    messages = rows.map((row) => JSON.parse(row.payload) as ConversationMessage);
  } else {
    const database = await openIndexedDb();
    const records = await requestResult<ConversationMessage[]>(
      database.transaction('messages', 'readonly').objectStore('messages')
        .index('conversationId').getAll(conversationId),
    );
    messages = records.sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
  }
  const conversation = await getLocalConversation(conversationId);
  if (!conversation) return messages;
  const pendingIds = new Set(
    (await getOutbox())
      .filter((item) => item.conversationId === conversationId)
      .map((item) => item.id),
  );
  return messages.filter((message) => {
    if (message.seq !== undefined) return message.seq > conversation.clearedBeforeSeq;
    return pendingIds.has(message.id)
      || !conversation.clearedBeforeAt
      || message.createdAt > conversation.clearedBeforeAt;
  });
}

async function getLocalMessageTombstoneIds(conversationId: string): Promise<Set<string>> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ id: string }>(
      "SELECT id FROM tombstones WHERE entity = 'message' AND conversation_id = ?",
      conversationId,
    );
    return new Set(rows.map((row) => row.id));
  }
  const database = await openIndexedDb();
  const rows = await requestResult<Array<{ id: string; conversationId: string; entity: string }>>(
    database.transaction('tombstones', 'readonly').objectStore('tombstones').getAll(),
  );
  return new Set(rows
    .filter((row) => row.entity === 'message' && row.conversationId === conversationId)
    .map((row) => row.id));
}

export async function refreshLocalConversationSummary(conversationId: string): Promise<void> {
  const conversation = await getLocalConversation(conversationId);
  if (!conversation) return;
  const messages = await getLocalMessages(conversationId);
  const deletedIds = await getLocalMessageTombstoneIds(conversationId);
  const latest = messages.filter((message) => !deletedIds.has(message.id)).at(-1);
  const lastMessage = latest
    ? latest.deletedForAll
      ? 'Ce message a été supprimé'
      : latest.text || (latest.type === 'audio'
        ? 'Message vocal'
        : latest.type === 'image' || latest.type === 'album'
          ? 'Photo'
          : latest.type === 'video'
            ? 'Vidéo'
            : latest.type === 'document'
              ? 'Document'
              : '')
    : null;
  await saveConversation({
    ...conversation,
    lastMessage,
    lastMessageAt: latest?.createdAt ?? null,
    lastMessageSenderId: latest?.senderId ?? null,
    lastMessageStatus: latest?.status,
  }, false);
}

export async function filterLocallyDeletedMessages(
  messages: ConversationMessage[],
): Promise<ConversationMessage[]> {
  if (!messages.length) return messages;
  const conversationId = messages[0].conversationId;
  const deletedIds = await getLocalMessageTombstoneIds(conversationId);
  return messages
    .filter((message) => !deletedIds.has(message.id))
    .map((message) => message.replyTo && deletedIds.has(message.replyTo.id)
      ? { ...message, replyTo: { ...message.replyTo, text: 'Message supprimé' } }
      : message);
}

function applyPendingConversationMutation(
  conversation: Conversation,
  mutation: PendingConversationMutation,
): Conversation {
  if (mutation.kind === 'delete') {
    if (conversation.lastMessageSeq > mutation.optimistic.clearedBeforeSeq) {
      return {
        ...conversation,
        isDeleted: false,
        deletedAt: null,
        clearedBeforeSeq: Math.max(
          conversation.clearedBeforeSeq,
          mutation.optimistic.clearedBeforeSeq,
        ),
        clearedBeforeAt: mutation.optimistic.clearedBeforeAt ?? conversation.clearedBeforeAt,
      };
    }
    return {
      ...conversation,
      isDeleted: true,
      deletedAt: mutation.optimistic.deletedAt,
      clearedBeforeSeq: mutation.optimistic.clearedBeforeSeq,
      clearedBeforeAt: mutation.optimistic.clearedBeforeAt,
      unreadCount: 0,
      lastMessage: null,
      lastMessageAt: null,
      lastMessageSenderId: null,
    };
  }
  return {
    ...conversation,
    ...(mutation.state.archived !== undefined ? {
      isArchived: mutation.state.archived,
      archivedAt: mutation.optimistic.archivedAt,
    } : {}),
    ...(mutation.state.archived === true ? { isPinned: false, pinnedAt: null } : {}),
    ...(mutation.state.pinned !== undefined ? {
      isPinned: mutation.state.pinned,
    } : {}),
    ...(mutation.state.muted_until !== undefined ? {
      isMuted: mutation.optimistic.isMuted,
      mutedUntil: mutation.optimistic.mutedUntil,
    } : {}),
  };
}

export async function saveConversation(conversation: Conversation, notify = true): Promise<void> {
  const existing = await getLocalConversation(conversation.id);
  let updated = normalizeLocalConversation({
    ...conversation,
    clearedBeforeAt: conversation.clearedBeforeAt
      ?? existing?.clearedBeforeAt
      ?? conversation.deletedAt,
  });
  for (const mutation of await getPendingConversationMutations(conversation.id)) {
    updated = applyPendingConversationMutation(updated, mutation);
  }
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO conversations(id, title, updated_at, payload) VALUES(?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at, payload=excluded.payload`,
      updated.id,
      updated.title,
      updated.updatedAt,
      JSON.stringify(updated),
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversations', 'readwrite');
    transaction.objectStore('conversations').put(updated);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer la discussion locale.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement de la discussion locale a été annulé.'));
    });
  }
  if (notify) notifyChanged();
}

export async function replaceLocalConversation(
  temporaryId: string,
  conversation: Conversation,
): Promise<void> {
  const existing = await getLocalConversation(conversation.id);
  const updated = normalizeLocalConversation({
    ...conversation,
    clearedBeforeAt: conversation.clearedBeforeAt
      ?? existing?.clearedBeforeAt
      ?? conversation.deletedAt,
  });
  await saveConversation(updated, false);
  if (temporaryId === conversation.id) {
    notifyChanged();
    return;
  }
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM conversations WHERE id = ?', temporaryId);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversations', 'readwrite');
    transaction.objectStore('conversations').delete(temporaryId);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de remplacer l’identifiant local de la discussion.'));
    });
  }
  notifyChanged();
}

export async function saveServerConversation(
  conversation: Conversation,
  notify = true,
): Promise<Conversation> {
  await saveConversation(conversation, notify);
  const saved = await getLocalConversation(conversation.id);
  if (!saved) throw new Error('La discussion n’a pas été enregistrée localement.');
  return saved;
}

export async function getPendingConversationMutations(
  conversationId?: string,
): Promise<PendingConversationMutation[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = conversationId
      ? await database.getAllAsync<{ payload: string }>(
          'SELECT payload FROM conversation_state_outbox WHERE conversation_id = ? ORDER BY created_at, id',
          conversationId,
        )
      : await database.getAllAsync<{ payload: string }>(
          'SELECT payload FROM conversation_state_outbox ORDER BY created_at, id',
        );
    return rows.map((row) => JSON.parse(row.payload) as PendingConversationMutation);
  }
  const database = await openIndexedDb();
  const rows = await requestResult<PendingConversationMutation[]>(
    database.transaction('conversation_state_outbox', 'readonly')
      .objectStore('conversation_state_outbox').getAll(),
  );
  return rows
    .filter((item) => !conversationId || item.conversationId === conversationId)
    .sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
}

let lastConversationMutationTime = 0;

function sameConversationState(
  first: ConversationStatePatch,
  second: ConversationStatePatch,
): boolean {
  return first.archived === second.archived
    && first.pinned === second.pinned
    && first.muted_until === second.muted_until;
}

async function getConversationMutationTimestamps(count: number): Promise<string[]> {
  const pending = await getPendingConversationMutations();
  const latestPendingTime = pending.reduce(
    (latest, mutation) => Math.max(latest, Date.parse(mutation.createdAt) || 0),
    0,
  );
  const firstTime = Math.max(Date.now(), latestPendingTime + 1, lastConversationMutationTime + 1);
  lastConversationMutationTime = firstTime + count - 1;
  return Array.from({ length: count }, (_, index) =>
    new Date(firstTime + index).toISOString());
}

function makeOptimisticConversation(
  previous: Conversation,
  kind: 'state' | 'delete',
  state: ConversationStatePatch,
  createdAt: string,
): Conversation {
  if (kind === 'delete') {
    return {
    ...previous,
    isDeleted: true,
    deletedAt: createdAt,
    clearedBeforeSeq: Math.max(previous.clearedBeforeSeq, previous.lastMessageSeq),
    clearedBeforeAt: createdAt,
    unreadCount: 0,
    lastMessage: null,
    lastMessageAt: null,
    lastMessageSenderId: null,
    isPinned: false,
    pinnedAt: null,
    };
  }
  return {
    ...previous,
    ...(state.archived === undefined ? {} : {
    isArchived: state.archived,
    archivedAt: state.archived ? previous.archivedAt ?? createdAt : null,
    }),
    ...(state.archived === true ? { isPinned: false, pinnedAt: null } : {}),
    ...(state.pinned !== undefined ? {
    isPinned: state.pinned,
    pinnedAt: state.pinned ? previous.pinnedAt ?? createdAt : null,
    } : {}),
    ...(state.muted_until !== undefined ? {
    mutedUntil: state.muted_until,
    isMuted: state.muted_until !== null
      && (state.muted_until === 0 || state.muted_until > Math.floor(Date.now() / 1000)),
    } : {}),
  };
}

export async function queueConversationMutation(
  conversationId: string,
  kind: 'state' | 'delete',
  state: ConversationStatePatch = {},
): Promise<PendingConversationMutation> {
  const pending = await getPendingConversationMutations(conversationId);
  const latest = pending.at(-1);
  if (latest?.kind === kind && sameConversationState(latest.state, state)) {
    return latest;
  }
  const previous = await getLocalConversation(conversationId);
  if (!previous) throw new Error('La discussion locale à modifier est introuvable.');
  const [createdAt] = await getConversationMutationTimestamps(1);
  const optimistic = makeOptimisticConversation(previous, kind, state, createdAt);
  const mutation: PendingConversationMutation = {
    id: Crypto.randomUUID(),
    conversationId,
    kind,
    state,
    previous,
    optimistic,
    createdAt,
    attempts: 0,
    nextAttemptAt: kind === 'delete' ? Date.now() + 5_500 : 0,
  };

  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync(
        `INSERT INTO conversations(id, title, updated_at, payload) VALUES(?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at, payload=excluded.payload`,
        optimistic.id,
        optimistic.title,
        optimistic.updatedAt,
        JSON.stringify(optimistic),
      );
      await database.runAsync(
        `INSERT INTO conversation_state_outbox(
           id, conversation_id, payload, created_at, attempts, next_attempt_at
         ) VALUES(?, ?, ?, ?, 0, 0)`,
        mutation.id,
        conversationId,
        JSON.stringify(mutation),
        createdAt,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(
      ['conversations', 'conversation_state_outbox'],
      'readwrite',
    );
    transaction.objectStore('conversations').put(optimistic);
    transaction.objectStore('conversation_state_outbox').put(mutation);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre cette action en attente.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('La mise en attente de cette action a été annulée.'));
    });
  }
  notifyChanged();
  return mutation;
}

export async function queueBulkConversationMutation(
  conversationIds: string[],
  kind: 'state' | 'delete',
  state: ConversationStatePatch = {},
): Promise<PendingConversationMutation[]> {
  if (
    conversationIds.length === 0
    || conversationIds.length > 500
    || new Set(conversationIds).size !== conversationIds.length
  ) {
    throw new Error('La sélection doit contenir entre 1 et 500 discussions uniques.');
  }
  const pending = await getPendingConversationMutations();
  const latestByConversation = new Map<string, PendingConversationMutation>();
  for (const mutation of pending) latestByConversation.set(mutation.conversationId, mutation);
  const latestMutations = conversationIds.map((id) => latestByConversation.get(id));
  const sharedBatchId = latestMutations[0]?.batchId;
  if (
    sharedBatchId
    && latestMutations.every((mutation) =>
      mutation?.batchId === sharedBatchId
      && mutation.kind === kind
      && sameConversationState(mutation.state, state),
    )
  ) {
    const batch = pending.filter((mutation) => mutation.batchId === sharedBatchId);
    if (
      batch.length === conversationIds.length
      && batch.every((mutation) => conversationIds.includes(mutation.conversationId))
    ) {
      return conversationIds.map((id) => latestByConversation.get(id)!);
    }
  }
  const conversations = new Map(
    [...await getLocalConversations('all'), ...await getLocalConversations('groups')]
      .map((conversation) => [conversation.id, conversation]),
  );
  const previous = conversationIds.map((id) => conversations.get(id));
  if (previous.some((conversation) => !conversation)) {
    throw new Error('Une discussion sélectionnée est introuvable dans la base locale.');
  }
  const createdAtValues = await getConversationMutationTimestamps(conversationIds.length);
  const batchId = Crypto.randomUUID();
  const mutations = conversationIds.map((conversationId, index) => {
    const before = previous[index]!;
    const createdAt = createdAtValues[index];
    const optimistic = makeOptimisticConversation(before, kind, state, createdAt);
    return {
      id: Crypto.randomUUID(),
      conversationId,
      batchId,
      kind,
      state,
      previous: before,
      optimistic,
      createdAt,
      attempts: 0,
      nextAttemptAt: kind === 'delete' ? Date.now() + 5_500 : 0,
    } satisfies PendingConversationMutation;
  });

  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      for (const mutation of mutations) {
        await database.runAsync(
          `INSERT INTO conversations(id, title, updated_at, payload) VALUES(?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at, payload=excluded.payload`,
          mutation.optimistic.id,
          mutation.optimistic.title,
          mutation.optimistic.updatedAt,
          JSON.stringify(mutation.optimistic),
        );
        await database.runAsync(
          `INSERT INTO conversation_state_outbox(
             id, conversation_id, payload, created_at, attempts, next_attempt_at
           ) VALUES(?, ?, ?, ?, 0, 0)`,
          mutation.id,
          mutation.conversationId,
          JSON.stringify(mutation),
          mutation.createdAt,
        );
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(
      ['conversations', 'conversation_state_outbox'],
      'readwrite',
    );
    for (const mutation of mutations) {
      transaction.objectStore('conversations').put(mutation.optimistic);
      transaction.objectStore('conversation_state_outbox').put(mutation);
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre la sélection en attente.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('La mise en attente de la sélection a été annulée.'));
    });
  }
  notifyChanged();
  return mutations;
}

export async function undoConversationMutation(
  mutation: PendingConversationMutation,
): Promise<boolean> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const result = await database.runAsync(
      'DELETE FROM conversation_state_outbox WHERE id = ?',
      mutation.id,
    );
    if (result.changes === 0) return false;
  } else {
    const pending = await getPendingConversationMutations(mutation.conversationId);
    if (!pending.some((item) => item.id === mutation.id)) return false;
    const database = await openIndexedDb();
    const transaction = database.transaction('conversation_state_outbox', 'readwrite');
    transaction.objectStore('conversation_state_outbox').delete(mutation.id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’annuler la modification de discussion.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('L’annulation de la modification de discussion a été interrompue.'));
    });
  }
  const current = await getLocalConversation(mutation.conversationId);
  if (current?.deletedAt === mutation.optimistic.deletedAt) {
    await saveConversation({
      ...current,
      isDeleted: mutation.previous.isDeleted,
      deletedAt: mutation.previous.deletedAt,
      clearedBeforeSeq: mutation.previous.clearedBeforeSeq,
      clearedBeforeAt: mutation.previous.clearedBeforeAt,
      unreadCount: mutation.previous.unreadCount,
      lastMessage: mutation.previous.lastMessage,
      lastMessageAt: mutation.previous.lastMessageAt,
      lastMessageSenderId: mutation.previous.lastMessageSenderId,
      isPinned: mutation.previous.isPinned,
      pinnedAt: mutation.previous.pinnedAt ?? null,
    });
  } else {
    notifyChanged();
  }
  return true;
}

export async function completeConversationMutation(id: string): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM conversation_state_outbox WHERE id = ?', id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversation_state_outbox', 'readwrite');
    transaction.objectStore('conversation_state_outbox').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer la modification de discussion.'));
    });
  }
  notifyChanged();
}

export async function completeConversationMutations(ids: string[]): Promise<void> {
  if (!ids.length) return;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      for (const id of ids) {
        await database.runAsync('DELETE FROM conversation_state_outbox WHERE id = ?', id);
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversation_state_outbox', 'readwrite');
    for (const id of ids) transaction.objectStore('conversation_state_outbox').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer les actions groupées.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('La confirmation des actions groupées a été interrompue.'));
    });
  }
  notifyChanged();
}

export async function retryConversationMutation(
  mutation: PendingConversationMutation,
): Promise<void> {
  const updated = mutation;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'UPDATE conversation_state_outbox SET payload = ?, attempts = ?, next_attempt_at = ? WHERE id = ?',
      JSON.stringify(updated),
      updated.attempts,
      updated.nextAttemptAt,
      updated.id,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversation_state_outbox', 'readwrite');
    transaction.objectStore('conversation_state_outbox').put(updated);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de reporter la modification de discussion.'));
    });
  }
}

export async function rollbackConversationMutation(
  mutation: PendingConversationMutation,
): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM conversation_state_outbox WHERE id = ?', mutation.id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('conversation_state_outbox', 'readwrite');
    transaction.objectStore('conversation_state_outbox').delete(mutation.id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’annuler la modification de discussion.'));
    });
  }
  const current = await getLocalConversation(mutation.conversationId);
  if (!current) return;
  const restored: Conversation = { ...current };
  if (mutation.kind === 'delete') {
    if (current.deletedAt === mutation.optimistic.deletedAt) {
      restored.isDeleted = mutation.previous.isDeleted;
      restored.deletedAt = mutation.previous.deletedAt;
      restored.clearedBeforeSeq = mutation.previous.clearedBeforeSeq;
      restored.clearedBeforeAt = mutation.previous.clearedBeforeAt;
      restored.isPinned = mutation.previous.isPinned;
      restored.pinnedAt = mutation.previous.pinnedAt ?? null;
      if (current.lastMessageSeq === mutation.optimistic.lastMessageSeq) {
        restored.lastMessage = mutation.previous.lastMessage;
        restored.lastMessageAt = mutation.previous.lastMessageAt;
        restored.lastMessageSenderId = mutation.previous.lastMessageSenderId;
        restored.unreadCount = mutation.previous.unreadCount;
      }
    }
  } else {
    if (mutation.state.archived !== undefined && current.isArchived === mutation.optimistic.isArchived) {
      restored.isArchived = mutation.previous.isArchived;
      restored.archivedAt = mutation.previous.archivedAt;
    }
    if (mutation.state.pinned !== undefined && current.isPinned === mutation.optimistic.isPinned) {
      restored.isPinned = mutation.previous.isPinned;
      restored.pinnedAt = mutation.previous.pinnedAt ?? null;
    }
    if (mutation.state.muted_until !== undefined && current.mutedUntil === mutation.optimistic.mutedUntil) {
      restored.isMuted = mutation.previous.isMuted;
      restored.mutedUntil = mutation.previous.mutedUntil;
    }
  }
  await saveConversation(restored);
}

const conversationMutationFailureListeners = new Set<(conversationId: string, message: string) => void>();

export function subscribeConversationMutationFailures(
  listener: (conversationId: string, message: string) => void,
): () => void {
  conversationMutationFailureListeners.add(listener);
  return () => conversationMutationFailureListeners.delete(listener);
}

export function notifyConversationMutationFailure(conversationId: string, message: string): void {
  for (const listener of conversationMutationFailureListeners) listener(conversationId, message);
}

export async function saveMessages(messages: ConversationMessage[], notify = true): Promise<void> {
  for (const message of messages) {
    await upsertMessage(message);
    if (message.deletedForAll) {
      await markMessagesDeletedForAll(message.conversationId, [message.id]);
    }
  }
  if (messages.length && notify) notifyChanged();
}

function getMessageSummary(message: ConversationMessage): string {
  if (message.deletedForAll) return 'Ce message a été supprimé';
  if (message.text) return message.text;
  if (message.type === 'audio') return 'Message vocal';
  if (message.type === 'image' || message.type === 'album') return 'Photo';
  if (message.type === 'video') return 'Vidéo';
  if (message.type === 'document') return 'Document';
  return '';
}

export async function applyRealtimeConversationEvent(
  event: Extract<
    ConversationSocketEvent,
    { type: 'message' | 'group_updated' | 'conversation_state_changed' | 'conversation_restored' }
  >,
  currentUserId: string,
  accessToken: string,
): Promise<void> {
  if (event.type === 'message') {
    const isDuplicate = await hasLocalMessage(event.data.id);
    const isLocallyVisible = (await filterLocallyDeletedMessages([event.data])).length > 0;
    await saveMessages([event.data], false);
    if (!isLocallyVisible) return;
    let conversation = await getLocalConversation(event.data.conversationId);
    if (!conversation) {
      try {
        const { conversationApi } = await import('../api/client');
        conversation = await conversationApi.getConversation(event.data.conversationId, accessToken);
      } catch (error) {
        console.warn('Le message temps réel a été enregistré, mais ses informations de discussion ne sont pas encore disponibles.', error);
        notifyChanged();
        return;
      }
    }
    const updated: Conversation = {
      ...conversation,
      ...(event.data.seq !== undefined && event.data.seq > conversation.clearedBeforeSeq
        ? { isDeleted: false, deletedAt: null }
        : {}),
      ...(event.data.seq === undefined || event.data.seq > conversation.lastMessageSeq ? {
        lastMessage: getMessageSummary(event.data),
        lastMessageAt: event.data.createdAt,
        lastMessageSenderId: event.data.senderId,
        lastMessageStatus: event.data.status ?? 'sent',
      } : {}),
      lastMessageSeq: Math.max(conversation.lastMessageSeq, event.data.seq ?? 0),
      ...(event.data.seq === undefined || event.data.seq > conversation.lastMessageSeq
        ? { updatedAt: event.data.createdAt }
        : {}),
      unreadCount: isDuplicate || event.data.seq !== undefined && event.data.seq <= conversation.clearedBeforeSeq
        || event.data.senderId === currentUserId
        ? conversation.unreadCount
        : conversation.unreadCount + 1,
    };
    await saveConversation(updated, false);
    notifyChanged();
    return;
  }

  const conversationId = event.data.conversationId;
  let conversation = await getLocalConversation(conversationId);
  if (!conversation && event.type !== 'group_updated') {
    try {
      const { conversationApi } = await import('../api/client');
      conversation = await conversationApi.getConversation(conversationId, accessToken);
    } catch (error) {
      console.warn('La discussion modifiée n’a pas encore pu être chargée localement.', error);
      return;
    }
  }
  if (!conversation) return;

  const updated: Conversation = event.type === 'group_updated'
    ? {
        ...conversation,
        avatarUrl: event.data.avatarUrl,
        avatarVersion: event.data.avatarVersion,
        lastMessage: event.data.systemMessage,
        lastMessageAt: event.data.createdAt,
        lastMessageSenderId: event.data.actorId,
        updatedAt: event.data.createdAt,
      }
    : {
        ...conversation,
        isArchived: event.data.archived,
        isPinned: event.data.pinned,
        pinnedAt: event.data.pinnedAt,
        isMuted: event.data.mutedUntil !== null
          && (event.data.mutedUntil === 0 || event.data.mutedUntil > Math.floor(Date.now() / 1000)),
        mutedUntil: event.data.mutedUntil,
        isDeleted: event.data.deletedAt !== null,
        deletedAt: event.data.deletedAt,
        clearedBeforeSeq: event.data.clearedBeforeSeq,
        clearedBeforeAt: event.data.deletedAt ?? conversation.clearedBeforeAt,
      };
  await saveServerConversation(updated);
}

export async function removeLocalMessage(id: string, conversationId: string, notify = true): Promise<void> {
  const deletedAt = new Date().toISOString();
  const message = (await getLocalMessages(conversationId)).find((item) => item.id === id);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM messages WHERE id = ?', id);
      await database.runAsync('DELETE FROM outbox WHERE id = ?', id);
      await database.runAsync(
        `INSERT INTO tombstones(id, conversation_id, entity, deleted_at) VALUES(?, ?, 'message', ?)
         ON CONFLICT(id) DO UPDATE SET deleted_at=excluded.deleted_at`,
        id,
        conversationId,
        deletedAt,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['messages', 'outbox', 'tombstones'], 'readwrite');
    transaction.objectStore('messages').delete(id);
    transaction.objectStore('outbox').delete(id);
    transaction.objectStore('tombstones').put({ id, conversationId, entity: 'message', deletedAt });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer le message local.'));
    });
  }
  const remainingMessages = await getLocalMessages(conversationId);
  for (const remaining of remainingMessages) {
    if (remaining.replyTo?.id === id) {
      await upsertMessage({ ...remaining, replyTo: { ...remaining.replyTo, text: 'Message supprimé' } });
    }
  }
  if (message?.pendingAudio) await removePendingAudio(message.pendingAudio.uri);
  for (const media of message?.pendingImages ?? []) await removePendingImage(media.uri);
  if (message?.pendingVideo) await removePendingVideo(message.pendingVideo);
  if (message?.pendingDocument) await removePendingDocument(message.pendingDocument);
  await refreshLocalConversationSummary(conversationId);
  if (notify) notifyChanged();
}

function asDeletedMessage(message: ConversationMessage, deletedByUserId?: string): ConversationMessage {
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
    pendingAudio: undefined,
    pendingImages: undefined,
    pendingVideo: undefined,
    pendingDocument: undefined,
  };
}

export async function markMessagesDeletedForAll(
  conversationId: string,
  messageIds: string[],
  removeMediaCache = true,
  snapshots: ConversationMessage[] = [],
  deletedByUserId?: string,
): Promise<void> {
  const locallySuppressedIds = await getLocalMessageTombstoneIds(conversationId);
  const deletedIds = new Set(messageIds.filter((id) => !locallySuppressedIds.has(id)));
  const localMessages = await getLocalMessages(conversationId);
  const currentIds = new Set(localMessages.map((message) => message.id));
  const messages = [
    ...localMessages,
    ...snapshots.filter((message) => !currentIds.has(message.id)),
  ];
  const updated = messages.map((message) => {
    if (deletedIds.has(message.id) && !locallySuppressedIds.has(message.id)) {
      return asDeletedMessage(message, deletedByUserId);
    }
    if (message.replyTo && deletedIds.has(message.replyTo.id)) {
      return {
        ...message,
        replyTo: { ...message.replyTo, text: '', deletedForAll: true },
      };
    }
    return message;
  });
  for (const message of updated) await upsertMessage(message, true);
  const visibleDeletedIds = [...deletedIds];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    for (const id of visibleDeletedIds) await database.runAsync('DELETE FROM tombstones WHERE id = ?', id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('tombstones', 'readwrite');
    for (const id of visibleDeletedIds) transaction.objectStore('tombstones').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre à jour les tombstones locaux.'));
    });
  }
  if (removeMediaCache) {
    for (const id of visibleDeletedIds) {
      await removeCachedMediaForMessage(messages.find((message) => message.id === id));
    }
  }
  await refreshLocalConversationSummary(conversationId);
  notifyChanged();
}

export async function enqueueMessageDeletion(
  messages: ConversationMessage[],
  scope: 'me' | 'all',
  nextAttemptAt: number,
): Promise<PendingMessageDeletion> {
  if (!messages.length || messages.length > 100) throw new Error('La sélection doit contenir entre 1 et 100 messages.');
  const conversationId = messages[0].conversationId;
  if (messages.some((message) => message.conversationId !== conversationId)) {
    throw new Error('Une suppression groupée ne peut viser qu’une seule discussion.');
  }
  const item: PendingMessageDeletion = {
    id: Crypto.randomUUID(),
    conversationId,
    messageIds: [...new Set(messages.map((message) => message.id))],
    scope,
    messages,
    createdAt: new Date().toISOString(),
    attempts: 0,
    nextAttemptAt,
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'INSERT INTO deletion_outbox(id, conversation_id, payload, created_at, next_attempt_at) VALUES(?, ?, ?, ?, ?)',
      item.id,
      conversationId,
      JSON.stringify(item),
      item.createdAt,
      item.nextAttemptAt,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('deletion_outbox', 'readwrite');
    transaction.objectStore('deletion_outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre la suppression en attente.'));
    });
  }
  if (scope === 'all') {
    await markMessagesDeletedForAll(conversationId, item.messageIds, false, messages);
  } else {
    for (const message of messages) await removeLocalMessage(message.id, conversationId, false);
    const remaining = await getLocalMessages(conversationId);
    const deletedIds = new Set(item.messageIds);
    await saveMessages(remaining.map((message) => message.replyTo && deletedIds.has(message.replyTo.id)
      ? { ...message, replyTo: { ...message.replyTo, text: 'Message supprimé' } }
      : message));
  }
  notifyChanged();
  return item;
}

export async function getPendingMessageDeletions(): Promise<PendingMessageDeletion[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM deletion_outbox ORDER BY created_at, id',
    );
    return rows.map((row) => JSON.parse(row.payload) as PendingMessageDeletion);
  }
  const database = await openIndexedDb();
  const items = await requestResult<PendingMessageDeletion[]>(
    database.transaction('deletion_outbox', 'readonly').objectStore('deletion_outbox').getAll(),
  );
  return items.sort((first, second) =>
    first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
}

export async function retryMessageDeletion(item: PendingMessageDeletion): Promise<void> {
  const updated = { ...item, attempts: item.attempts + 1 };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'UPDATE deletion_outbox SET payload = ?, next_attempt_at = ? WHERE id = ?',
      JSON.stringify(updated),
      updated.nextAttemptAt,
      updated.id,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('deletion_outbox', 'readwrite');
    transaction.objectStore('deletion_outbox').put(updated);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de reporter la suppression.'));
    });
  }
}

export async function completeMessageDeletion(item: PendingMessageDeletion): Promise<void> {
  for (const message of item.messages) await removeCachedMediaForMessage(message);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM deletion_outbox WHERE id = ?', item.id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('deletion_outbox', 'readwrite');
    transaction.objectStore('deletion_outbox').delete(item.id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer la suppression.'));
    });
  }
  notifyChanged();
}

export async function rollbackMessageDeletion(item: PendingMessageDeletion): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM deletion_outbox WHERE id = ?', item.id);
      for (const message of item.messages) {
        await database.runAsync('DELETE FROM tombstones WHERE id = ?', message.id);
        await database.runAsync(
          `INSERT INTO messages(id, conversation_id, sender_id, body, created_at, status, payload)
           VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
          message.id,
          message.conversationId,
          message.senderId,
          message.text,
          message.createdAt,
          message.status,
          JSON.stringify(message),
        );
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['deletion_outbox', 'messages', 'tombstones'], 'readwrite');
    transaction.objectStore('deletion_outbox').delete(item.id);
    for (const message of item.messages) {
      transaction.objectStore('messages').put(message);
      transaction.objectStore('tombstones').delete(message.id);
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de restaurer les messages.'));
    });
  }
  const deletedMessages = new Map(item.messages.map((message) => [message.id, message]));
  const currentMessages = await getLocalMessages(item.conversationId);
  const restoredQuotes = currentMessages.map((message) => {
    const quoted = message.replyTo ? deletedMessages.get(message.replyTo.id) : undefined;
    if (!quoted || !message.replyTo) return message;
    const { deletedForAll: _deletedForAll, ...replyTo } = message.replyTo;
    return { ...message, replyTo: { ...replyTo, text: quoted.text } };
  });
  await saveMessages(restoredQuotes);
  await refreshLocalConversationSummary(item.conversationId);
  notifyChanged();
}

export async function undoMessageDeletion(id: string): Promise<PendingMessageDeletion | undefined> {
  const item = (await getPendingMessageDeletions()).find((deletion) => deletion.id === id);
  if (!item) return undefined;
  await rollbackMessageDeletion(item);
  return item;
}

export async function removeLocalConversation(id: string, notify = true): Promise<void> {
  const messages = await getLocalMessages(id);
  const queuedItems = (await getOutbox()).filter((item) => item.conversationId === id);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM conversations WHERE id = ?', id);
      await database.runAsync('DELETE FROM messages WHERE conversation_id = ?', id);
      await database.runAsync('DELETE FROM outbox WHERE conversation_id = ?', id);
      await database.runAsync('DELETE FROM deletion_outbox WHERE conversation_id = ?', id);
      await database.runAsync('DELETE FROM conversation_state_outbox WHERE conversation_id = ?', id);
      await database.runAsync(
        'DELETE FROM sync_state WHERE key = ?',
        `preference:group-avatar-events:${id}`,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(
      [
        'conversations',
        'messages',
        'outbox',
        'deletion_outbox',
        'conversation_state_outbox',
        'sync_state',
      ],
      'readwrite',
    );
    transaction.objectStore('conversations').delete(id);
    transaction.objectStore('sync_state').delete(`preference:group-avatar-events:${id}`);
    const messages = transaction.objectStore('messages').index('conversationId');
    const keys = await requestResult<IDBValidKey[]>(messages.getAllKeys(id));
    for (const key of keys) transaction.objectStore('messages').delete(key);
    for (const item of queuedItems) transaction.objectStore('outbox').delete(item.id);
    const queuedDeletions = await requestResult<PendingMessageDeletion[]>(
      transaction.objectStore('deletion_outbox').getAll(),
    );
    for (const item of queuedDeletions) {
      if (item.conversationId === id) transaction.objectStore('deletion_outbox').delete(item.id);
    }
    const queuedConversationMutations = await requestResult<PendingConversationMutation[]>(
      transaction.objectStore('conversation_state_outbox').getAll(),
    );
    for (const item of queuedConversationMutations) {
      if (item.conversationId === id) {
        transaction.objectStore('conversation_state_outbox').delete(item.id);
      }
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer la discussion locale.'));
    });
  }
  for (const message of messages) {
    if (message.pendingAudio) await removePendingAudio(message.pendingAudio.uri);
    for (const media of message.pendingImages ?? []) await removePendingImage(media.uri);
    if (message.pendingVideo) await removePendingVideo(message.pendingVideo);
    if (message.pendingDocument) await removePendingDocument(message.pendingDocument);
  }
  for (const item of queuedItems) {
    if (item.pendingAudio) await removePendingAudio(item.pendingAudio.uri);
    for (const media of item.pendingImages ?? []) await removePendingImage(media.uri);
    if (item.pendingVideo) await removePendingVideo(item.pendingVideo);
    if (item.pendingDocument) await removePendingDocument(item.pendingDocument);
  }
  if (notify) notifyChanged();
}

export async function clearLocalConversationMessages(id: string, notify = true): Promise<void> {
  const messages = await getLocalMessages(id);
  const queuedItems = (await getOutbox()).filter((item) => item.conversationId === id);
  const messageIds = new Set([
    ...messages.map((message) => message.id),
    ...queuedItems.map((item) => item.id),
  ]);
  const deletedAt = new Date().toISOString();
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM messages WHERE conversation_id = ?', id);
      await database.runAsync('DELETE FROM outbox WHERE conversation_id = ?', id);
      for (const messageId of messageIds) {
        await database.runAsync(
          `INSERT INTO tombstones(id, conversation_id, entity, deleted_at) VALUES(?, ?, 'message', ?)
           ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id, deleted_at=excluded.deleted_at`,
          messageId,
          id,
          deletedAt,
        );
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(
      ['messages', 'outbox', 'tombstones'],
      'readwrite',
    );
    const messageKeys = await requestResult<IDBValidKey[]>(
      transaction.objectStore('messages').index('conversationId').getAllKeys(id),
    );
    for (const key of messageKeys) transaction.objectStore('messages').delete(key);
    for (const item of queuedItems) transaction.objectStore('outbox').delete(item.id);
    for (const messageId of messageIds) {
      transaction.objectStore('tombstones').put({
        id: messageId,
        conversationId: id,
        entity: 'message',
        deletedAt,
      });
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de vider la discussion locale.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Le vidage local de la discussion a été annulé.'));
    });
  }
  for (const message of messages) {
    await removeCachedMediaForMessage(message);
    if (message.pendingAudio) await removePendingAudio(message.pendingAudio.uri);
    for (const media of message.pendingImages ?? []) await removePendingImage(media.uri);
    if (message.pendingVideo) await removePendingVideo(message.pendingVideo);
    if (message.pendingDocument) await removePendingDocument(message.pendingDocument);
  }
  for (const item of queuedItems) {
    if (item.pendingAudio) await removePendingAudio(item.pendingAudio.uri);
    for (const media of item.pendingImages ?? []) await removePendingImage(media.uri);
    if (item.pendingVideo) await removePendingVideo(item.pendingVideo);
    if (item.pendingDocument) await removePendingDocument(item.pendingDocument);
  }
  await refreshLocalConversationSummary(id);
  const conversation = await getLocalConversation(id);
  if (conversation) await saveConversation({ ...conversation, unreadCount: 0 }, false);
  if (notify) notifyChanged();
}

export async function enqueueMessage(
  message: ConversationMessage,
  attempts = 0,
  nextAttemptAt = 0,
): Promise<void> {
  const item: OutboxItem = {
    id: message.id,
    conversationId: message.conversationId,
    text: message.text,
    ...(message.replyTo?.id ? { replyToId: message.replyTo.id } : {}),
    ...(message.pendingAudio ? { pendingAudio: message.pendingAudio } : {}),
    ...(message.pendingImages ? { pendingImages: message.pendingImages } : {}),
    ...(message.pendingVideo ? { pendingVideo: message.pendingVideo } : {}),
    ...(message.pendingDocument ? { pendingDocument: message.pendingDocument } : {}),
    createdAt: message.createdAt,
    attempts,
    nextAttemptAt,
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync(
        `INSERT INTO messages(id, conversation_id, sender_id, body, created_at, status, payload)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, payload=excluded.payload`,
        message.id,
        message.conversationId,
        message.senderId,
        message.text,
        message.createdAt,
        message.status,
        JSON.stringify(message),
      );
      await database.runAsync(
        `INSERT INTO outbox(id, conversation_id, payload, created_at, attempts, next_attempt_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, attempts=excluded.attempts,
           next_attempt_at=excluded.next_attempt_at`,
        item.id,
        item.conversationId,
        JSON.stringify(item),
        item.createdAt,
        item.attempts,
        item.nextAttemptAt,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['messages', 'outbox'], 'readwrite');
    transaction.objectStore('messages').put(message);
    transaction.objectStore('outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre le message en attente.'));
    });
  }
  notifyChanged();
}

export async function getOutbox(): Promise<OutboxItem[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM outbox ORDER BY created_at, id',
    );
    return rows.map((row) => JSON.parse(row.payload) as OutboxItem);
  }
  const database = await openIndexedDb();
  const items = await requestResult<OutboxItem[]>(
    database.transaction('outbox', 'readonly').objectStore('outbox').getAll(),
  );
  return items.sort((first, second) =>
    first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
}

export async function updateQueuedMessage(
  item: OutboxItem,
  status: 'sending' | 'failed',
): Promise<void> {
  const messages = await getLocalMessages(item.conversationId);
  const message = messages.find((entry) => entry.id === item.id);
  if (message) {
    await upsertMessage({ ...message, status: getQueuedMessageStatus(message.status, status) });
  }
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    if (status === 'failed') {
      await database.runAsync('DELETE FROM outbox WHERE id = ?', item.id);
    } else {
      await database.runAsync(
        'UPDATE outbox SET payload = ?, attempts = ?, next_attempt_at = ? WHERE id = ?',
        JSON.stringify(item),
        item.attempts,
        item.nextAttemptAt,
        item.id,
      );
    }
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('outbox', 'readwrite');
    if (status === 'failed') transaction.objectStore('outbox').delete(item.id);
    else transaction.objectStore('outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre à jour la file d’envoi.'));
    });
  }
  notifyChanged();
}

export async function acknowledgeQueuedMessage(
  clientMessageId: string,
  serverMessage: ConversationMessage,
  mediaIds: string[] = [],
  notify = true,
): Promise<void> {
  const existing = (await getLocalMessages(serverMessage.conversationId))
    .find((message) => message.id === clientMessageId);
  const statusRank: Record<ConversationMessage['status'], number> = {
    sending: 0,
    failed: 0,
    sent: 1,
    delivered: 2,
    read: 3,
  };
  const acknowledgedMessage = {
    ...serverMessage,
    status: existing && statusRank[existing.status] > statusRank.sent
      ? existing.status
      : 'sent' as const,
  };
  let mediaIndex = existing?.pendingAudio ? 1 : 0;
  for (const media of existing?.pendingImages ?? []) {
    const mediaId = mediaIds[mediaIndex++];
    if (!mediaId) continue;
    try {
      await cacheSentConversationMedia(mediaId, media.uri, 'image');
    } catch (error) {
      console.warn('Impossible de conserver localement la photo envoyée.', error);
    }
  }
  if (existing?.pendingVideo) {
    const mediaId = mediaIds[mediaIndex];
    if (mediaId) {
      try {
        await cacheSentConversationMedia(mediaId, existing.pendingVideo.uri, 'video');
      } catch (error) {
        console.warn('Impossible de conserver localement la vidéo envoyée.', error);
      }
    }
  }
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM outbox WHERE id = ?', clientMessageId);
      if (clientMessageId !== serverMessage.id) {
        await database.runAsync('DELETE FROM messages WHERE id = ?', clientMessageId);
      }
      await upsertMessage(acknowledgedMessage, true);
      await database.runAsync('DELETE FROM tombstones WHERE id = ?', clientMessageId);
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['outbox', 'messages', 'tombstones'], 'readwrite');
    transaction.objectStore('outbox').delete(clientMessageId);
    if (clientMessageId !== serverMessage.id) transaction.objectStore('messages').delete(clientMessageId);
    transaction.objectStore('messages').put(acknowledgedMessage);
    transaction.objectStore('tombstones').delete(clientMessageId);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer le message envoyé.'));
    });
  }
  if (!existing && clientMessageId !== serverMessage.id) {
    await upsertMessage(acknowledgedMessage, true);
  }
  if (existing?.pendingAudio) await removePendingAudio(existing.pendingAudio.uri);
  for (const media of existing?.pendingImages ?? []) await removePendingImage(media.uri);
  if (existing?.pendingVideo) await removePendingVideo(existing.pendingVideo);
  if (existing?.pendingDocument) await removePendingDocument(existing.pendingDocument);
  if (notify) notifyChanged();
}

export async function applySyncEvents(events: SyncEvent[]): Promise<void> {
  for (const event of events) {
    if (event.entity === 'conversation') {
      if (event.action === 'upsert') await saveServerConversation(event.data, false);
      else await removeLocalConversation(event.data.id, false);
    } else if (event.entity === 'message') {
      if (event.action === 'upsert') {
        await upsertMessage(event.data);
        if (event.data.deletedForAll) {
          await markMessagesDeletedForAll(
            event.data.conversationId,
            [event.data.id],
            true,
            [],
            event.data.deletedByUserId,
          );
        }
      } else await removeLocalMessage(event.data.id, event.data.conversationId, false);
    } else if (Platform.OS !== 'web') {
      const database = await getSqlite();
      await database.runAsync(
        'INSERT INTO users(id, payload) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
        event.data.id,
        JSON.stringify(event.data),
      );
    } else {
      const database = await openIndexedDb();
      const transaction = database.transaction('users', 'readwrite');
      transaction.objectStore('users').put(event.data);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le contact local.'));
      });
    }
    await setCursor(event.cursor);
  }
  if (events.length) notifyChanged();
}

export async function searchLocalConversations(query: string): Promise<Set<string>> {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return new Set();
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ id: string }>(
      `SELECT DISTINCT c.id
       FROM conversations AS c
       LEFT JOIN messages AS m ON m.conversation_id = c.id
       WHERE LOWER(c.title) LIKE '%' || LOWER(?) || '%'
          OR LOWER(m.body) LIKE '%' || LOWER(?) || '%'`,
      normalized,
      normalized,
    );
    return new Set(rows.map((row) => row.id));
  }
  const database = await openIndexedDb();
  const transaction = database.transaction(['conversations', 'messages'], 'readonly');
  const [conversations, messages] = await Promise.all([
    requestResult<Conversation[]>(transaction.objectStore('conversations').getAll()),
    requestResult<ConversationMessage[]>(transaction.objectStore('messages').getAll()),
  ]);
  const ids = new Set(
    conversations
      .filter((conversation) => conversation.title.toLocaleLowerCase().includes(normalized))
      .map((conversation) => conversation.id),
  );
  for (const message of messages) {
    if (message.text.toLocaleLowerCase().includes(normalized)) ids.add(message.conversationId);
  }
  return ids;
}

export async function storeLocalUser(user: {
  id: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
}): Promise<void> {
  const payload = { ...user, avatarUrl: user.avatarUrl ?? null };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'INSERT INTO users(id, payload) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      user.id,
      JSON.stringify(payload),
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('users', 'readwrite');
    transaction.objectStore('users').put(payload);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le compte local.'));
    });
  }
}

export type PendingMessageDeletion = {
  id: string;
  conversationId: string;
  messageIds: string[];
  scope: 'me' | 'all';
  messages: ConversationMessage[];
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
};

export async function getSyncCursor(): Promise<number> {
  return getCursor();
}

export async function advanceSyncCursor(cursor: number): Promise<void> {
  if (cursor > await getCursor()) await setCursor(cursor);
}

export async function getRealtimeCursor(userId: string, scope: string): Promise<number> {
  const key = `realtime:${userId}:${scope}`;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ value: string }>(
      'SELECT value FROM sync_state WHERE key = ?',
      key,
    );
    return Number(row?.value ?? 0);
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readonly');
  const row = await requestResult<{ key: string; value: number } | undefined>(
    transaction.objectStore('sync_state').get(key),
  );
  return row?.value ?? 0;
}

export async function advanceRealtimeCursor(
  userId: string,
  scope: string,
  cursor: number,
): Promise<void> {
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error('The real-time cursor must be a non-negative safe integer.');
  }
  const key = `realtime:${userId}:${scope}`;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO sync_state(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value = MAX(
         CAST(sync_state.value AS INTEGER),
         CAST(excluded.value AS INTEGER)
       )`,
      key,
      String(cursor),
    );
    return;
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readwrite');
  const store = transaction.objectStore('sync_state');
  const read = store.get(key);
  read.onsuccess = () => {
    const current = read.result as { key: string; value: number } | undefined;
    store.put({ key, value: Math.max(current?.value ?? 0, cursor) });
  };
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le curseur temps réel.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement du curseur temps réel a été annulé.'));
  });
}

export async function getLastSyncAt(): Promise<string | null> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'lastSyncedAt'",
    );
    return row?.value ?? null;
  }
  const database = await openIndexedDb();
  const row = await requestResult<{ key: string; value: string } | undefined>(
    database.transaction('sync_state', 'readonly').objectStore('sync_state').get('lastSyncedAt'),
  );
  return row?.value ?? null;
}

export async function setLastSyncAt(value: string): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      "INSERT INTO sync_state(key, value) VALUES('lastSyncedAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      value,
    );
    return;
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readwrite');
  transaction.objectStore('sync_state').put({ key: 'lastSyncedAt', value });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer la dernière synchronisation.'));
  });
}

type StoryClockReference = {
  cursor: number;
  serverTime: number;
  localTime: number;
};

function storyCacheKey(storyId: string): string {
  return `story:${storyId}`;
}

function flattenStoryFeed(feed: StoryFeed): { stories: Story[]; authors: StoryGroup[] } {
  const authors = [
    ...(feed.myStories.length
      ? [{
          id: feed.myStories[0].userId,
          displayName: feed.myStories[0].displayName,
          isVerified: feed.myStories[0].isVerified,
          avatarUrl: feed.myStories[0].avatarUrl,
          hasUnseen: false,
          stories: feed.myStories,
        }]
      : []),
    ...feed.recent,
    ...feed.viewed,
  ];
  return {
    stories: authors.flatMap((author) => author.stories),
    authors,
  };
}

async function getStoryClockReference(): Promise<StoryClockReference | null> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'storyClock'",
    );
    if (!row) return null;
    try {
      return JSON.parse(row.value) as StoryClockReference;
    } catch (error) {
      console.warn('Le repère horaire local des stories est invalide.', error);
      return null;
    }
  }
  const database = await openIndexedDb();
  const row = await requestResult<{ key: string; value: string } | undefined>(
    database.transaction('sync_state', 'readonly').objectStore('sync_state').get('storyClock'),
  );
  if (!row) return null;
  try {
    return JSON.parse(row.value) as StoryClockReference;
  } catch (error) {
    console.warn('Le repère horaire local des stories est invalide.', error);
    return null;
  }
}

function estimatedServerTime(reference: StoryClockReference | null): number {
  if (!reference) return Date.now();
  return Math.max(reference.serverTime, reference.serverTime + Math.max(0, Date.now() - reference.localTime));
}

async function purgeExpiredLocalStories(now: string): Promise<void> {
  let expiredIds: string[];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    expiredIds = (await database.getAllAsync<{ id: string }>(
      'SELECT id FROM stories WHERE expires_at <= ?',
      now,
    )).map((story) => story.id);
    if (expiredIds.length) {
      await database.withTransactionAsync(async () => {
        await database.runAsync('DELETE FROM stories WHERE expires_at <= ?', now);
        await database.runAsync('DELETE FROM story_views WHERE story_id NOT IN (SELECT id FROM stories)');
      });
    }
  } else {
    const database = await openIndexedDb();
    const readTransaction = database.transaction(['stories', 'story_views'], 'readonly');
    const [allStories, allViews] = await Promise.all([
      requestResult<Array<{ id: string; expiresAt: string }>>(
        readTransaction.objectStore('stories').getAll(),
      ),
      requestResult<Array<{ id: string; storyId: string }>>(
        readTransaction.objectStore('story_views').getAll(),
      ),
    ]);
    expiredIds = allStories.filter((story) => story.expiresAt <= now).map((story) => story.id);
    const expired = new Set(expiredIds);
    const transaction = database.transaction(['stories', 'story_views'], 'readwrite');
    const storyStore = transaction.objectStore('stories');
    const viewStore = transaction.objectStore('story_views');
    for (const id of expiredIds) storyStore.delete(id);
    for (const view of allViews) if (expired.has(view.storyId)) viewStore.delete(view.id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de purger les stories expirées.'));
    });
  }
  if (expiredIds.length) {
    await removeCachedMedia(expiredIds.flatMap((id) => [storyCacheKey(id), `story-thumb:${id}`]));
  }
}

export async function getStoryPublishOutbox(userId?: string): Promise<StoryPublishOutboxItem[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = userId
      ? await database.getAllAsync<{ payload: string }>(
          'SELECT payload FROM story_publish_outbox WHERE user_id = ? ORDER BY created_at, id',
          userId,
        )
      : await database.getAllAsync<{ payload: string }>(
          'SELECT payload FROM story_publish_outbox ORDER BY created_at, id',
        );
    return rows.map((row) => JSON.parse(row.payload) as StoryPublishOutboxItem);
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('story_publish_outbox', 'readonly');
  const rows = await requestResult<StoryPublishOutboxItem[]>(
    transaction.objectStore('story_publish_outbox').getAll(),
  );
  return rows
    .filter((item) => !userId || item.userId === userId)
    .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
}

export async function saveStoryPublishOutbox(item: StoryPublishOutboxItem): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO story_publish_outbox(id, user_id, payload, created_at, status)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, status = excluded.status`,
      item.id,
      item.userId,
      JSON.stringify(item),
      item.createdAt,
      item.status,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('story_publish_outbox', 'readwrite');
    transaction.objectStore('story_publish_outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer la story en attente.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement de la story a été annulé.'));
    });
  }
  notifyChanged();
}

export async function removeStoryPublishOutbox(storyId: string): Promise<void> {
  const item = (await getStoryPublishOutbox()).find((candidate) => candidate.id === storyId);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM story_publish_outbox WHERE id = ?', storyId);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('story_publish_outbox', 'readwrite');
    transaction.objectStore('story_publish_outbox').delete(storyId);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de retirer la story de la file locale.'));
    });
  }
  if (item?.media?.type === 'photo') await removePendingImage(item.media.uri);
  if (item?.media?.type === 'video') {
    await removePendingVideo({
      uri: item.media.uri,
      thumbnailUri: item.media.thumbnailUri ?? '',
      mimeType: item.media.contentType as PendingVideo['mimeType'],
      fileName: item.media.fileName,
      size: item.media.size,
      width: item.media.width,
      height: item.media.height,
      durationSeconds: item.media.durationSeconds,
    });
  }
  if (item?.story.localMediaUri && item.story.localMediaUri !== item.media?.uri) {
    if (item.story.type === 'photo') await removePendingImage(item.story.localMediaUri);
    if (item.story.type === 'video') {
      await removePendingVideo({ uri: item.story.localMediaUri, thumbnailUri: '' });
    }
  }
  notifyChanged();
}

export async function saveLocalPublishedStory(story: Story): Promise<void> {
  const authorPayload = JSON.stringify({
    id: story.userId,
    displayName: story.displayName,
    isVerified: story.isVerified,
    avatarUrl: story.avatarUrl,
  });
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync(
        `INSERT INTO stories(id, user_id, created_at, expires_at, payload) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id,
           created_at = excluded.created_at, expires_at = excluded.expires_at,
           payload = excluded.payload`,
        story.id,
        story.userId,
        story.createdAt,
        story.expiresAt,
        JSON.stringify(story),
      );
      const author = await database.getFirstAsync<{ sort_order: number }>(
        'SELECT sort_order FROM story_authors WHERE user_id = ?',
        story.userId,
      );
      const sortOrder = author?.sort_order ?? ((await database.getFirstAsync<{ value: number }>(
        'SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM story_authors',
      ))?.value ?? 0);
      await database.runAsync(
        `INSERT INTO story_authors(user_id, sort_order, payload) VALUES(?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload`,
        story.userId,
        sortOrder,
        authorPayload,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['stories', 'story_authors'], 'readwrite');
    transaction.objectStore('stories').put({
      id: story.id,
      userId: story.userId,
      createdAt: story.createdAt,
      expiresAt: story.expiresAt,
      payload: story,
    });
    const authors = transaction.objectStore('story_authors');
    const existing = await requestResult<{ userId: string; sortOrder: number } | undefined>(
      authors.get(story.userId),
    );
    const allAuthors = await requestResult<Array<{ sortOrder: number }>>(authors.getAll());
    authors.put({
      userId: story.userId,
      sortOrder: existing?.sortOrder ?? allAuthors.reduce((max, author) => Math.max(max, author.sortOrder), -1) + 1,
      payload: authorPayload,
    });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer la story publiée localement.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement local de la story a été annulé.'));
    });
  }
  notifyChanged();
}

export async function getLocalStoryFeed(viewerId: string): Promise<StoryFeed> {
  const now = new Date(estimatedServerTime(await getStoryClockReference())).toISOString();
  await purgeExpiredLocalStories(now);
  let stories: Story[];
  let authors: { userId: string; sortOrder: number; payload: string }[];
  let viewedIds: Set<string>;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM stories WHERE expires_at > ? ORDER BY created_at, id',
      now,
    );
    stories = rows.map((row) => JSON.parse(row.payload) as Story);
    authors = await database.getAllAsync<{ userId: string; sortOrder: number; payload: string }>(
      'SELECT user_id AS userId, sort_order AS sortOrder, payload FROM story_authors ORDER BY sort_order',
    );
    const views = await database.getAllAsync<{ story_id: string }>(
      'SELECT story_id FROM story_views WHERE viewer_id = ?',
      viewerId,
    );
    viewedIds = new Set(views.map((view) => view.story_id));
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['stories', 'story_authors', 'story_views'], 'readonly');
    const [storyRows, authorRows, viewRows] = await Promise.all([
      requestResult<Array<{ id: string; userId: string; createdAt: string; expiresAt: string; payload: Story }>>(
        transaction.objectStore('stories').getAll(),
      ),
      requestResult<Array<{ userId: string; sortOrder: number; payload: string }>>(
        transaction.objectStore('story_authors').getAll(),
      ),
      requestResult<Array<{ id: string; storyId: string; viewerId: string }>>(
        transaction.objectStore('story_views').getAll(),
      ),
    ]);
    stories = storyRows.filter((story) => story.expiresAt > now).map((story) => story.payload);
    authors = authorRows.sort((first, second) => first.sortOrder - second.sortOrder);
    viewedIds = new Set(viewRows.filter((view) => view.viewerId === viewerId).map((view) => view.storyId));
  }
  const byAuthor = new Map<string, Story[]>();
  for (const story of stories) {
    const authorStories = byAuthor.get(story.userId) ?? [];
    authorStories.push({ ...story, viewed: story.viewed || viewedIds.has(story.id) });
    byAuthor.set(story.userId, authorStories);
  }
  const authorPayloads = authors.map((author) => {
    const saved = JSON.parse(author.payload) as Omit<StoryGroup, 'stories' | 'hasUnseen'>;
    const authorStories = byAuthor.get(author.userId) ?? [];
    const hasUnseen = authorStories.some((story) => !story.viewed);
    return {
      ...saved,
      stories: authorStories,
      hasUnseen,
    };
  }).filter((author) => author.stories.length > 0);
  const serverStories = authorPayloads.find((author) => author.stories[0]?.userId === viewerId)?.stories ?? [];
  const localStories = (await getStoryPublishOutbox(viewerId)).map((item): Story => ({
    ...item.story,
    mediaUrl: null,
    thumbnailUrl: null,
    localMediaUri: item.media?.uri,
    localThumbnailUri: item.media?.thumbnailUri,
    uploadState: item.status,
    uploadProgress: item.progress,
    uploadError: item.lastError,
    idempotencyKey: item.idempotencyKey,
  }));
  const ownStories = new Map(serverStories.map((story) => [story.id, story]));
  for (const story of localStories) ownStories.set(story.id, story);
  return {
    myStories: [...ownStories.values()].sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id),
    ),
    recent: authorPayloads.filter((author) =>
      author.stories[0]?.userId !== viewerId && author.hasUnseen,
    ),
    viewed: authorPayloads.filter((author) =>
      author.stories[0]?.userId !== viewerId && !author.hasUnseen,
    ),
  };
}

export async function saveStorySnapshot(
  snapshot: StorySyncSnapshot,
  viewerId: string,
): Promise<void> {
  const flattened = flattenStoryFeed(snapshot);
  const tombstones = new Set(snapshot.tombstones);
  const authors = flattened.authors
    .map((author) => ({
      ...author,
      stories: author.stories.filter((story) => !tombstones.has(story.id)),
    }))
    .filter((author) => author.stories.length > 0);
  let stories: Story[] = [];
  let nextIds = new Set<string>();
  let oldIds: string[];
  let removedIds: string[];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    oldIds = (await database.getAllAsync<{ id: string }>('SELECT id FROM stories')).map((row) => row.id);
    const mergePlan = buildStoryMergePlan(
      flattened.stories,
      snapshot.invalidStoryIds,
      snapshot.tombstones,
      oldIds,
    );
    stories = mergePlan.stories;
    nextIds = mergePlan.retainedIds;
    removedIds = mergePlan.removedIds;
    await database.withTransactionAsync(async () => {
      for (const story of stories) {
        const localView = await database.getFirstAsync<{ viewed_at: string }>(
          'SELECT viewed_at FROM story_views WHERE story_id = ? AND viewer_id = ?',
          story.id,
          viewerId,
        );
        const savedStory = { ...story, viewed: story.viewed || Boolean(localView) };
        await database.runAsync(
          `INSERT INTO stories(id, user_id, created_at, expires_at, payload) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id,
             created_at = excluded.created_at, expires_at = excluded.expires_at,
             payload = excluded.payload`,
          story.id,
          story.userId,
          story.createdAt,
          story.expiresAt,
          JSON.stringify(savedStory),
        );
      }
      for (const [sortOrder, author] of authors.entries()) {
        const { stories: _stories, ...authorData } = author;
        await database.runAsync(
          `INSERT INTO story_authors(user_id, sort_order, payload) VALUES(?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET sort_order = excluded.sort_order,
             payload = excluded.payload`,
          author.id,
          sortOrder,
          JSON.stringify(authorData),
        );
      }
      for (const id of removedIds) {
        await database.runAsync('DELETE FROM stories WHERE id = ?', id);
        await database.runAsync('DELETE FROM story_views WHERE story_id = ?', id);
      }
      for (const id of tombstones) {
        await database.runAsync('DELETE FROM stories WHERE id = ?', id);
        await database.runAsync('DELETE FROM story_views WHERE story_id = ?', id);
      }
      await database.runAsync(
        'DELETE FROM story_authors WHERE user_id NOT IN (SELECT DISTINCT user_id FROM stories)',
      );
      const clock: StoryClockReference = {
        cursor: snapshot.cursor,
        serverTime: Date.parse(snapshot.serverTime),
        localTime: Date.now(),
      };
      await database.runAsync(
        "INSERT INTO sync_state(key, value) VALUES('storyClock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(clock),
      );
      await database.runAsync(
        "INSERT INTO sync_state(key, value) VALUES('storyLastSyncAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        snapshot.serverTime,
      );
    });
  } else {
    const database = await openIndexedDb();
    const readTransaction = database.transaction(['stories', 'story_views'], 'readonly');
    const [previousStories, previousViews] = await Promise.all([
      requestResult<Array<{ id: string; userId: string }>>(
        readTransaction.objectStore('stories').getAll(),
      ),
      requestResult<Array<{ id: string; storyId: string; viewerId: string }>>(
        readTransaction.objectStore('story_views').getAll(),
      ),
    ]);
    oldIds = previousStories.map((story) => story.id);
    const mergePlan = buildStoryMergePlan(
      flattened.stories,
      snapshot.invalidStoryIds,
      snapshot.tombstones,
      oldIds,
    );
    stories = mergePlan.stories;
    nextIds = mergePlan.retainedIds;
    removedIds = mergePlan.removedIds;
    const previousAuthorIds = new Set(previousStories.map((story) => story.userId));
    const localViewed = new Set(previousViews
      .filter((view) => view.viewerId === viewerId)
      .map((view) => view.storyId));
    const transaction = database.transaction(
      ['stories', 'story_authors', 'story_views', 'sync_state'],
      'readwrite',
    );
    const storyStore = transaction.objectStore('stories');
    const authorStore = transaction.objectStore('story_authors');
    const viewStore = transaction.objectStore('story_views');
    for (const story of previousStories) {
      if (!nextIds.has(story.id)) storyStore.delete(story.id);
    }
    for (const story of stories) {
      storyStore.put({
        id: story.id,
        userId: story.userId,
        createdAt: story.createdAt,
        expiresAt: story.expiresAt,
        payload: { ...story, viewed: story.viewed || localViewed.has(story.id) },
      });
    }
    for (const [sortOrder, author] of authors.entries()) {
      const { stories: _stories, ...authorData } = author;
      authorStore.put({ userId: author.id, sortOrder, payload: JSON.stringify(authorData) });
    }
    const retainedAuthorIds = new Set([
      ...stories.map((story) => story.userId),
      ...previousStories
        .filter((story) => nextIds.has(story.id))
        .map((story) => story.userId),
    ]);
    for (const authorId of previousAuthorIds) {
      if (!retainedAuthorIds.has(authorId)) authorStore.delete(authorId);
    }
    for (const view of previousViews) {
      if (!nextIds.has(view.storyId)) viewStore.delete(view.id);
    }
    const clock: StoryClockReference = {
      cursor: snapshot.cursor,
      serverTime: Date.parse(snapshot.serverTime),
      localTime: Date.now(),
    };
    const syncStore = transaction.objectStore('sync_state');
    syncStore.put({ key: 'storyClock', value: JSON.stringify(clock) });
    syncStore.put({ key: 'storyLastSyncAt', value: snapshot.serverTime });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer le fil local des stories.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('L’enregistrement du fil local des stories a été annulé.'));
    });
  }
  await purgeExpiredLocalStories(new Date(Date.parse(snapshot.serverTime)).toISOString());
  const queuedDeletes = await getPendingStoryMutations();
  for (const mutation of queuedDeletes) {
    if (mutation.action === 'delete' && nextIds.has(mutation.storyId)) {
      await removeLocalStory(mutation.storyId, false);
    }
  }
  if (removedIds.length) {
    await removeCachedMedia(removedIds.flatMap((id) => [storyCacheKey(id), `story-thumb:${id}`]));
  }
  if (snapshot.tombstones.length) {
    await removeCachedMedia(snapshot.tombstones.flatMap((id) => [storyCacheKey(id), `story-thumb:${id}`]));
  }
  notifyChanged();
}

export async function getStorySyncCursor(): Promise<number> {
  return (await getStoryClockReference())?.cursor ?? 0;
}

export async function getLastStorySyncAt(): Promise<string | null> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = 'storyLastSyncAt'",
    );
    return row?.value ?? null;
  }
  const database = await openIndexedDb();
  const row = await requestResult<{ value: string } | undefined>(
    database.transaction('sync_state', 'readonly').objectStore('sync_state').get('storyLastSyncAt'),
  );
  return row?.value ?? null;
}

export async function queueStoryView(storyId: string, viewerId: string): Promise<void> {
  const now = new Date().toISOString();
  const mutation: PendingStoryMutation = {
    id: `view:${viewerId}:${storyId}`,
    storyId,
    action: 'view',
    createdAt: now,
    attempts: 0,
    nextAttemptAt: 0,
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync(
        'INSERT OR IGNORE INTO story_views(story_id, viewer_id, viewed_at, synced) VALUES(?, ?, ?, 0)',
        storyId,
        viewerId,
        now,
      );
      await database.runAsync(
        `INSERT OR IGNORE INTO story_outbox(id, story_id, action, payload, created_at)
         VALUES(?, ?, 'view', ?, ?)`,
        mutation.id,
        storyId,
        JSON.stringify(mutation),
        now,
      );
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['story_views', 'story_outbox'], 'readwrite');
    transaction.objectStore('story_views').put({
      id: `${viewerId}:${storyId}`,
      storyId,
      viewerId,
      viewedAt: now,
      synced: false,
    });
    transaction.objectStore('story_outbox').put(mutation);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer la vue locale.'));
    });
  }
  notifyChanged();
}

export async function queueStoryDeletion(storyId: string): Promise<void> {
  const now = new Date().toISOString();
  const mutation: PendingStoryMutation = {
    id: `delete:${storyId}`,
    storyId,
    action: 'delete',
    createdAt: now,
    attempts: 0,
    nextAttemptAt: 0,
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM stories WHERE id = ?', storyId);
      await database.runAsync('DELETE FROM story_views WHERE story_id = ?', storyId);
      await database.runAsync(
        `INSERT OR IGNORE INTO story_outbox(id, story_id, action, payload, created_at)
         VALUES(?, ?, 'delete', ?, ?)`,
        mutation.id,
        storyId,
        JSON.stringify(mutation),
        now,
      );
    });
  } else {
    const database = await openIndexedDb();
    const readTransaction = database.transaction('story_views', 'readonly');
    const allViews = await requestResult<Array<{ id: string; storyId: string }>>(
      readTransaction.objectStore('story_views').getAll(),
    );
    const transaction = database.transaction(['stories', 'story_views', 'story_outbox'], 'readwrite');
    transaction.objectStore('stories').delete(storyId);
    const views = transaction.objectStore('story_views');
    for (const view of allViews) if (view.storyId === storyId) views.delete(view.id);
    transaction.objectStore('story_outbox').put(mutation);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de préparer la suppression locale.'));
    });
  }
  await removeCachedMedia([storyCacheKey(storyId), `story-thumb:${storyId}`]);
  notifyChanged();
}

export async function getPendingStoryMutations(): Promise<PendingStoryMutation[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM story_outbox ORDER BY created_at, id',
    );
    return rows.map((row) => JSON.parse(row.payload) as PendingStoryMutation);
  }
  const database = await openIndexedDb();
  return requestResult<PendingStoryMutation[]>(
    database.transaction('story_outbox', 'readonly').objectStore('story_outbox').getAll(),
  );
}

export async function completeStoryMutation(mutation: PendingStoryMutation): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM story_outbox WHERE id = ?', mutation.id);
      if (mutation.action === 'view') {
        await database.runAsync(
          'UPDATE story_views SET synced = 1 WHERE story_id = ?',
          mutation.storyId,
        );
      } else {
        await database.runAsync('DELETE FROM stories WHERE id = ?', mutation.storyId);
      }
    });
  } else {
    const database = await openIndexedDb();
    const readTransaction = database.transaction('story_views', 'readonly');
    const allViews = mutation.action === 'view'
      ? await requestResult<Array<{ id: string; storyId: string; synced: boolean }>>(
          readTransaction.objectStore('story_views').getAll(),
        )
      : [];
    const transaction = database.transaction(['story_outbox', 'story_views', 'stories'], 'readwrite');
    transaction.objectStore('story_outbox').delete(mutation.id);
    if (mutation.action === 'view') {
      const views = transaction.objectStore('story_views');
      for (const view of allViews) {
        if (view.storyId === mutation.storyId) views.put({ ...view, synced: true });
      }
    } else {
      transaction.objectStore('stories').delete(mutation.storyId);
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer la synchronisation de la story.'));
    });
  }
  notifyChanged();
}

export async function retryStoryMutation(mutation: PendingStoryMutation): Promise<void> {
  const updated = {
    ...mutation,
    attempts: mutation.attempts + 1,
    nextAttemptAt: Date.now() + Math.min(60_000, 1000 * (2 ** Math.min(mutation.attempts, 6))),
  };
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'UPDATE story_outbox SET payload = ?, attempts = ?, next_attempt_at = ? WHERE id = ?',
      JSON.stringify(updated),
      updated.attempts,
      updated.nextAttemptAt,
      updated.id,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('story_outbox', 'readwrite');
    transaction.objectStore('story_outbox').put(updated);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de reprogrammer la synchronisation de la story.'));
    });
  }
}

async function removeLocalStory(storyId: string, notify = true): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM stories WHERE id = ?', storyId);
    await database.runAsync('DELETE FROM story_views WHERE story_id = ?', storyId);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['stories', 'story_views'], 'readwrite');
    transaction.objectStore('stories').delete(storyId);
    const views = transaction.objectStore('story_views');
    const allViews = await requestResult<Array<{ id: string; storyId: string }>>(views.getAll());
    for (const view of allViews) if (view.storyId === storyId) views.delete(view.id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer la story locale.'));
    });
  }
  await removeCachedMedia([storyCacheKey(storyId)]);
  if (notify) notifyChanged();
}

export async function getLocalPreference(key: string): Promise<unknown> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ value: string }>(
      'SELECT value FROM sync_state WHERE key = ?',
      `preference:${key}`,
    );
    return row ? JSON.parse(row.value) : undefined;
  }
  const database = await openIndexedDb();
  const row = await requestResult<{ key: string; value: string } | undefined>(
    database.transaction('sync_state', 'readonly').objectStore('sync_state').get(`preference:${key}`),
  );
  return row ? JSON.parse(row.value) : undefined;
}

export async function setLocalPreference(key: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('La préférence locale doit pouvoir être sérialisée.');
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      'INSERT INTO sync_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      `preference:${key}`,
      serialized,
    );
    return;
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('sync_state', 'readwrite');
  transaction.objectStore('sync_state').put({ key: `preference:${key}`, value: serialized });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’enregistrer une préférence locale.'));
  });
}

export async function saveCachedPost(userId: string, post: Post): Promise<void> {
  const id = `${userId}:${post.id}`;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO posts_cache(user_id, post_id, created_at, payload) VALUES(?, ?, ?, ?)
       ON CONFLICT(user_id, post_id) DO UPDATE SET created_at=excluded.created_at, payload=excluded.payload`,
      userId, post.id, post.createdAt, JSON.stringify(post),
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('posts_cache', 'readwrite');
    transaction.objectStore('posts_cache').put({ id, userId, postId: post.id, createdAt: post.createdAt, payload: post });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre le post en cache.'));
    });
  }
  notifyChanged();
}

export async function getCachedPosts(userId: string): Promise<Post[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM posts_cache WHERE user_id = ? ORDER BY created_at DESC, post_id DESC', userId,
    );
    return rows.flatMap((row) => {
      try { return [JSON.parse(row.payload) as Post]; } catch { return []; }
    });
  }
  const database = await openIndexedDb();
  const rows = await requestResult<Array<{ userId: string; createdAt: string; payload: Post }>>(
    database.transaction('posts_cache', 'readonly').objectStore('posts_cache').index('userId').getAll(userId),
  );
  return rows.map((row) => row.payload).sort((first, second) =>
    second.createdAt.localeCompare(first.createdAt) || second.id.localeCompare(first.id));
}

export async function retainCachedPosts(userId: string, postIds: string[]): Promise<Post[]> {
  const keep = new Set(postIds);
  const cached = await getCachedPosts(userId);
  const removed = cached.filter((post) => !keep.has(post.id));
  if (!removed.length) return [];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      for (const post of removed) {
        await database.runAsync('DELETE FROM posts_cache WHERE user_id = ? AND post_id = ?', userId, post.id);
        await database.runAsync('DELETE FROM post_comments_cache WHERE user_id = ? AND post_id = ?', userId, post.id);
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['posts_cache', 'post_comments_cache'], 'readwrite');
    for (const post of removed) {
      transaction.objectStore('posts_cache').delete(`${userId}:${post.id}`);
      transaction.objectStore('post_comments_cache').delete(`${userId}:${post.id}`);
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de purger les posts hors fil.'));
    });
  }
  notifyChanged();
  return removed;
}

export async function removeCachedPostsByAuthor(userId: string, authorId: string): Promise<void> {
  const posts = await getCachedPosts(userId);
  const ids = posts.filter((post) => post.authorId === authorId).map((post) => post.id);
  if (!ids.length) return;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      for (const postId of ids) {
        await database.runAsync('DELETE FROM posts_cache WHERE user_id = ? AND post_id = ?', userId, postId);
        await database.runAsync('DELETE FROM post_comments_cache WHERE user_id = ? AND post_id = ?', userId, postId);
      }
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(['posts_cache', 'post_comments_cache'], 'readwrite');
    for (const postId of ids) {
      transaction.objectStore('posts_cache').delete(`${userId}:${postId}`);
      transaction.objectStore('post_comments_cache').delete(`${userId}:${postId}`);
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’effacer les posts masqués du cache.'));
    });
  }
  notifyChanged();
}

export async function saveCachedPostComments(userId: string, postId: string, comments: PostComment[]): Promise<void> {
  const id = `${userId}:${postId}`;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO post_comments_cache(user_id, post_id, payload) VALUES(?, ?, ?)
       ON CONFLICT(user_id, post_id) DO UPDATE SET payload=excluded.payload`,
      userId, postId, JSON.stringify(comments),
    );
    return;
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('post_comments_cache', 'readwrite');
  transaction.objectStore('post_comments_cache').put({ id, userId, postId, payload: comments });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre les commentaires en cache.'));
  });
}

export async function getCachedPostComments(userId: string, postId: string): Promise<PostComment[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ payload: string }>(
      'SELECT payload FROM post_comments_cache WHERE user_id = ? AND post_id = ?', userId, postId,
    );
    try { return row ? JSON.parse(row.payload) as PostComment[] : []; } catch { return []; }
  }
  const database = await openIndexedDb();
  const row = await requestResult<{ payload: PostComment[] } | undefined>(
    database.transaction('post_comments_cache', 'readonly').objectStore('post_comments_cache').get(`${userId}:${postId}`),
  );
  return row?.payload ?? [];
}

export async function enqueuePostOperation(item: PostOutboxItem): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO post_outbox(id, user_id, kind, payload, created_at, attempts, next_attempt_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, attempts=excluded.attempts,
         next_attempt_at=excluded.next_attempt_at`,
      item.id, item.userId, item.kind, JSON.stringify(item), item.createdAt, item.attempts, item.nextAttemptAt,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('post_outbox', 'readwrite');
    transaction.objectStore('post_outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre l’action Post en attente.'));
    });
  }
  notifyChanged();
}

export async function enqueueReport(item: ReportOutboxItem): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync(
      `INSERT INTO report_outbox(id, user_id, payload, created_at, attempts, next_attempt_at)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, attempts=excluded.attempts,
         next_attempt_at=excluded.next_attempt_at`,
      item.id, item.userId, JSON.stringify(item), item.createdAt, item.attempts, item.nextAttemptAt,
    );
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('report_outbox', 'readwrite');
    transaction.objectStore('report_outbox').put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre le signalement en attente.'));
    });
  }
  notifyChanged();
}

export async function getReportOutbox(userId: string): Promise<ReportOutboxItem[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM report_outbox WHERE user_id = ? ORDER BY created_at, id',
      userId,
    );
    return rows.flatMap((row) => {
      try { return [JSON.parse(row.payload) as ReportOutboxItem]; } catch { return []; }
    });
  }
  const database = await openIndexedDb();
  const rows = await requestResult<ReportOutboxItem[]>(
    database.transaction('report_outbox', 'readonly').objectStore('report_outbox').index('userId').getAll(userId),
  );
  return rows.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
}

export async function removeReportOutboxItem(id: string): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM report_outbox WHERE id = ?', id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('report_outbox', 'readwrite');
    transaction.objectStore('report_outbox').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer la synchronisation du signalement.'));
    });
  }
  notifyChanged();
}

export async function getPostOutbox(userId: string): Promise<PostOutboxItem[]> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const rows = await database.getAllAsync<{ payload: string }>(
      'SELECT payload FROM post_outbox WHERE user_id = ? ORDER BY created_at, id', userId,
    );
    return rows.flatMap((row) => {
      try { return [JSON.parse(row.payload) as PostOutboxItem]; } catch { return []; }
    });
  }
  const database = await openIndexedDb();
  const rows = await requestResult<PostOutboxItem[]>(
    database.transaction('post_outbox', 'readonly').objectStore('post_outbox').index('userId').getAll(userId),
  );
  return rows.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
}

export async function removePostOutboxItem(id: string): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.runAsync('DELETE FROM post_outbox WHERE id = ?', id);
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction('post_outbox', 'readwrite');
    transaction.objectStore('post_outbox').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de confirmer la synchronisation Post.'));
    });
  }
  notifyChanged();
}

export async function removePostOutboxForPosts(userId: string, postIds: string[]): Promise<void> {
  const hidden = new Set(postIds);
  const pending = await getPostOutbox(userId);
  const removed = pending.filter((item) => item.postId && hidden.has(item.postId));
  for (const item of removed) await removePostOutboxItem(item.id);
}

export async function getCachedMedia(key: string): Promise<{ uri: string; size: number } | null> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const record = await database.getFirstAsync<{ local_uri: string; size: number }>(
      'SELECT local_uri, size FROM media_cache WHERE id = ?',
      key,
    );
    if (!record || !new File(record.local_uri).exists) return null;
    return { uri: record.local_uri, size: record.size };
  }
  const database = await openIndexedDb();
  const record = await requestResult<{ id: string; blob: Blob; size: number } | undefined>(
    database.transaction('media_cache', 'readonly').objectStore('media_cache').get(key),
  );
  if (!record) return null;
  const uri = URL.createObjectURL(record.blob);
  objectUrls.add(uri);
  return { uri, size: record.size };
}

export async function removeCachedMedia(keys: string[]): Promise<void> {
  for (const key of new Set(keys)) {
    if (Platform.OS !== 'web') {
      const database = await getSqlite();
      const record = await database.getFirstAsync<{ local_uri: string }>(
        'SELECT local_uri FROM media_cache WHERE id = ?',
        key,
      );
      await database.runAsync('DELETE FROM media_cache WHERE id = ?', key);
      if (record) {
        const file = new File(record.local_uri);
        if (file.exists) file.delete();
      }
    } else {
      const database = await openIndexedDb();
      const transaction = database.transaction('media_cache', 'readwrite');
      transaction.objectStore('media_cache').delete(key);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer le média du cache.'));
      });
    }
  }
}

async function removeCachedMediaForMessage(message: ConversationMessage | undefined): Promise<void> {
  if (!message) return;
  const keys = (message.media ?? []).flatMap((media) => [
    media.id,
    `document:${media.id}`,
    `video-thumb:${media.id}`,
  ]);
  await removeCachedMedia(keys);
}

export async function cacheMedia(key: string, sourceUrl: string, fileName?: string): Promise<{ uri: string; size: number }> {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const existing = await database.getFirstAsync<{ local_uri: string; size: number }>(
      'SELECT local_uri, size FROM media_cache WHERE id = ?',
      key,
    );
    if (existing && new File(existing.local_uri).exists) {
      return { uri: existing.local_uri, size: existing.size };
    }
    const directory = new Directory(Paths.cache, 'mboa-media');
    directory.create({ idempotent: true, intermediates: true });
    const extension = key.startsWith('video-thumb:')
      ? '.jpg'
      : fileName?.match(/\.(pdf|docx?|xlsx?|pptx?|txt|log|csv|zip|jpe?g|png|webp|mp4|mov|webm)$/i)?.[0]
        ?? new URL(sourceUrl).pathname.match(/\.(jpg|jpeg|png|webp|mp4|mov|webm)$/i)?.[0]
        ?? '.media';
    const file = await File.downloadFileAsync(sourceUrl, new File(directory, `${digest}${extension}`), {
      idempotent: true,
    });
    const size = file.size ?? 0;
    await database.runAsync(
      `INSERT INTO media_cache(id, source_url, local_uri, size, cached_at)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET source_url=excluded.source_url, local_uri=excluded.local_uri,
         size=excluded.size, cached_at=excluded.cached_at`,
      key,
      sourceUrl,
      file.uri,
      size,
      new Date().toISOString(),
    );
    return { uri: file.uri, size };
  }
  const database = await openIndexedDb();
  const response = await fetchSessionResource(sourceUrl);
  if (!response.ok) throw new Error(`Le média n’a pas pu être téléchargé (HTTP ${response.status}).`);
  const blob = await response.blob();
  const transaction = database.transaction('media_cache', 'readwrite');
  transaction.objectStore('media_cache').put({
    id: key,
    sourceUrl,
    blob,
    size: blob.size,
    cachedAt: new Date().toISOString(),
  });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de mettre le média en cache.'));
  });
  const uri = URL.createObjectURL(blob);
  objectUrls.add(uri);
  return { uri, size: blob.size };
}

export async function cacheStoryMedia(
  storyId: string,
  sourceUrl: string,
  type: 'photo' | 'video',
): Promise<{ uri: string; size: number }> {
  const cached = await cacheMedia(
    storyCacheKey(storyId),
    sourceUrl,
    type === 'video' ? 'story.mp4' : 'story.jpg',
  );
  const configuredLimit = await getLocalPreference('storyCacheLimitBytes');
  const limit = typeof configuredLimit === 'number' && Number.isSafeInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : 200 * 1024 * 1024;
  await trimStoryMediaCache(limit);
  return cached;
}

export async function trimStoryMediaCache(limitBytes = 200 * 1024 * 1024): Promise<void> {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) {
    throw new Error('La limite du cache de stories doit être un nombre positif.');
  }
  let records: Array<{ id: string; size: number; cachedAt: string }>;
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    records = await database.getAllAsync<{ id: string; size: number; cachedAt: string }>(
      `SELECT id, size, cached_at AS cachedAt FROM media_cache
       WHERE id LIKE 'story:%' ORDER BY cached_at ASC, id ASC`,
    );
  } else {
    const database = await openIndexedDb();
    records = (await requestResult<Array<{ id: string; size: number; cachedAt: string }>>(
      database.transaction('media_cache', 'readonly').objectStore('media_cache').getAll(),
    ))
      .filter((record) => record.id.startsWith('story:'))
      .sort((first, second) =>
        first.cachedAt.localeCompare(second.cachedAt) || first.id.localeCompare(second.id));
  }
  let total = records.reduce((sum, record) => sum + record.size, 0);
  const evict: string[] = [];
  for (const record of records) {
    if (total <= limitBytes) break;
    total -= record.size;
    evict.push(record.id);
  }
  if (evict.length) await removeCachedMedia(evict);
}

export async function getStoryMediaCacheSize(): Promise<number> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const row = await database.getFirstAsync<{ total: number }>(
      "SELECT COALESCE(SUM(size), 0) AS total FROM media_cache WHERE id LIKE 'story:%'",
    );
    return row?.total ?? 0;
  }
  const database = await openIndexedDb();
  const records = await requestResult<Array<{ id: string; size: number }>>(
    database.transaction('media_cache', 'readonly').objectStore('media_cache').getAll(),
  );
  return records.filter((record) => record.id.startsWith('story:'))
    .reduce((total, record) => total + record.size, 0);
}

export async function clearStoryMediaCache(): Promise<void> {
  let keys: string[];
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    keys = (await database.getAllAsync<{ id: string }>(
      "SELECT id FROM media_cache WHERE id LIKE 'story:%'",
    )).map((record) => record.id);
  } else {
    const database = await openIndexedDb();
    keys = (await requestResult<Array<{ id: string }>>(
      database.transaction('media_cache', 'readonly').objectStore('media_cache').getAll(),
    )).map((record) => record.id).filter((id) => id.startsWith('story:'));
  }
  await removeCachedMedia(keys);
}

export async function persistPendingAudio(messageId: string, uri: string): Promise<string> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (!file.exists) throw new Error('L’enregistrement vocal n’est plus disponible sur cet appareil.');
    return uri;
  }
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error('Impossible de conserver l’enregistrement vocal dans le navigateur.');
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('L’enregistrement vocal est vide.');
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').put({ id: messageId, blob });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver le vocal hors ligne.'));
  });
  return `${localAudioPrefix}${messageId}`;
}

export async function getPendingAudioSource(uri: string): Promise<{ uri: string; blob?: Blob; size: number }> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (!file.exists || file.size === null || file.size === 0) {
      throw new Error('L’enregistrement vocal est introuvable.');
    }
    return { uri, size: file.size };
  }
  if (!uri.startsWith(localAudioPrefix)) {
    const response = await fetchSessionResource(uri);
    if (!response.ok) throw new Error('Impossible de lire le vocal enregistré.');
    const blob = await response.blob();
    return { uri, blob, size: blob.size };
  }
  const id = uri.slice(localAudioPrefix.length);
  const database = await openIndexedDb();
  const stored = await requestResult<{ id: string; blob: Blob } | undefined>(
    database.transaction('pending_media', 'readonly').objectStore('pending_media').get(id),
  );
  if (!stored || stored.blob.size === 0) throw new Error('Le vocal en attente est introuvable dans ce navigateur.');
  return { uri, blob: stored.blob, size: stored.blob.size };
}

export async function getPendingAudioPlaybackUri(uri: string): Promise<string> {
  if (Platform.OS !== 'web' || !uri.startsWith(localAudioPrefix)) return uri;
  const id = uri.slice(localAudioPrefix.length);
  const cached = pendingAudioObjectUrls.get(id);
  if (cached) return cached;
  const source = await getPendingAudioSource(uri);
  if (!source.blob) throw new Error('Le fichier vocal local ne peut pas être lu.');
  const objectUrl = URL.createObjectURL(source.blob);
  pendingAudioObjectUrls.set(id, objectUrl);
  objectUrls.add(objectUrl);
  return objectUrl;
}

export async function removePendingAudio(uri: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (!uri.startsWith(localAudioPrefix)) return;
    const id = uri.slice(localAudioPrefix.length);
    const objectUrl = pendingAudioObjectUrls.get(id);
    if (objectUrl) {
      pendingAudioObjectUrls.delete(id);
      releaseCachedMediaUri(objectUrl);
    }
    const database = await openIndexedDb();
    const transaction = database.transaction('pending_media', 'readwrite');
    transaction.objectStore('pending_media').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer le vocal local.'));
    });
    return;
  }
  const file = new File(uri);
  if (file.exists) file.delete();
}

export async function persistPendingImage(
  messageId: string,
  index: number,
  uri: string,
): Promise<string> {
  const mediaId = `${messageId}-${index}.jpg`;
  if (Platform.OS !== 'web') {
    const source = new File(uri);
    if (!source.exists) throw new Error('La photo sélectionnée n’est plus disponible sur cet appareil.');
    const directory = new Directory(Paths.document, 'mboa-outbox');
    directory.create({ idempotent: true, intermediates: true });
    const destination = new File(directory, mediaId);
    await source.copy(destination);
    return destination.uri;
  }
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error('Impossible de conserver la photo dans le navigateur.');
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('La photo sélectionnée est vide.');
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').put({ id: mediaId, blob, mimeType: 'image/jpeg' });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver la photo hors ligne.'));
  });
  return `${localImagePrefix}${mediaId}`;
}

export async function getPendingImageSource(uri: string): Promise<{ uri: string; blob?: Blob; size: number }> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (!file.exists || file.size === null || file.size === 0) {
      throw new Error('La photo en attente est introuvable.');
    }
    return { uri, size: file.size };
  }
  if (!uri.startsWith(localImagePrefix)) {
    const response = await fetchSessionResource(uri);
    if (!response.ok) throw new Error('Impossible de lire la photo sélectionnée.');
    const blob = await response.blob();
    return { uri, blob, size: blob.size };
  }
  const id = uri.slice(localImagePrefix.length);
  const database = await openIndexedDb();
  const stored = await requestResult<{ id: string; blob: Blob } | undefined>(
    database.transaction('pending_media', 'readonly').objectStore('pending_media').get(id),
  );
  if (!stored || stored.blob.size === 0) throw new Error('La photo en attente est introuvable dans ce navigateur.');
  return { uri, blob: stored.blob, size: stored.blob.size };
}

export async function getPendingImagePlaybackUri(uri: string): Promise<string> {
  if (Platform.OS !== 'web' || !uri.startsWith(localImagePrefix)) return uri;
  const id = uri.slice(localImagePrefix.length);
  const cached = pendingImageObjectUrls.get(id);
  if (cached) return cached;
  const source = await getPendingImageSource(uri);
  if (!source.blob) throw new Error('La photo locale ne peut pas être affichée.');
  const objectUrl = URL.createObjectURL(source.blob);
  pendingImageObjectUrls.set(id, objectUrl);
  objectUrls.add(objectUrl);
  return objectUrl;
}

export async function removePendingImage(uri: string): Promise<void> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (file.exists) file.delete();
    return;
  }
  if (!uri.startsWith(localImagePrefix)) return;
  const id = uri.slice(localImagePrefix.length);
  const objectUrl = pendingImageObjectUrls.get(id);
  if (objectUrl) {
    pendingImageObjectUrls.delete(id);
    releaseCachedMediaUri(objectUrl);
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').delete(id);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer la photo locale.'));
  });
}

export async function persistPendingVideo(
  messageId: string,
  fileName: string,
  uri: string,
): Promise<string> {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const mediaId = `${messageId}-${safeName}`;
  if (Platform.OS !== 'web') {
    const source = new File(uri);
    if (!source.exists) throw new Error('La vidéo sélectionnée n’est plus disponible sur cet appareil.');
    const directory = new Directory(Paths.document, 'mboa-outbox');
    directory.create({ idempotent: true, intermediates: true });
    const destination = new File(directory, mediaId);
    await source.copy(destination);
    return destination.uri;
  }
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error('Impossible de conserver la vidéo dans le navigateur.');
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('La vidéo sélectionnée est vide.');
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').put({ id: mediaId, blob, mimeType: 'video/mp4' });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver la vidéo hors ligne.'));
  });
  return `${localVideoPrefix}${mediaId}`;
}

export async function getPendingVideoSource(uri: string): Promise<{ uri: string; blob?: Blob; size: number }> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (!file.exists || file.size === null || file.size === 0) {
      throw new Error('La vidéo en attente est introuvable.');
    }
    return { uri, size: file.size };
  }
  if (!uri.startsWith(localVideoPrefix)) {
    const response = await fetchSessionResource(uri);
    if (!response.ok) throw new Error('Impossible de lire la vidéo sélectionnée.');
    const blob = await response.blob();
    return { uri, blob, size: blob.size };
  }
  const id = uri.slice(localVideoPrefix.length);
  const database = await openIndexedDb();
  const stored = await requestResult<{ id: string; blob: Blob } | undefined>(
    database.transaction('pending_media', 'readonly').objectStore('pending_media').get(id),
  );
  if (!stored || stored.blob.size === 0) throw new Error('La vidéo en attente est introuvable dans ce navigateur.');
  return { uri, blob: stored.blob, size: stored.blob.size };
}

export async function getPendingVideoPlaybackUri(uri: string): Promise<string> {
  if (Platform.OS !== 'web' || !uri.startsWith(localVideoPrefix)) return uri;
  const id = uri.slice(localVideoPrefix.length);
  const cached = pendingVideoObjectUrls.get(id);
  if (cached) return cached;
  const source = await getPendingVideoSource(uri);
  if (!source.blob) throw new Error('La vidéo locale ne peut pas être affichée.');
  const objectUrl = URL.createObjectURL(source.blob);
  pendingVideoObjectUrls.set(id, objectUrl);
  objectUrls.add(objectUrl);
  return objectUrl;
}

export async function removePendingVideo(
  video: Pick<PendingVideo, 'uri' | 'thumbnailUri'> & Partial<Omit<PendingVideo, 'uri' | 'thumbnailUri'>>,
): Promise<void> {
  if (Platform.OS !== 'web') {
    const file = new File(video.uri);
    if (file.exists) file.delete();
  } else if (video.uri.startsWith(localVideoPrefix)) {
    const id = video.uri.slice(localVideoPrefix.length);
    const objectUrl = pendingVideoObjectUrls.get(id);
    if (objectUrl) {
      pendingVideoObjectUrls.delete(id);
      releaseCachedMediaUri(objectUrl);
    }
    const database = await openIndexedDb();
    const transaction = database.transaction('pending_media', 'readwrite');
    transaction.objectStore('pending_media').delete(id);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer la vidéo locale.'));
    });
  }
  if (video.thumbnailUri) await removePendingImage(video.thumbnailUri);
}

export async function persistPendingDocument(
  messageId: string,
  fileName: string,
  uri: string,
): Promise<string> {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const mediaId = `${messageId}-${safeName}`;
  if (Platform.OS !== 'web') {
    const source = new File(uri);
    if (!source.exists) throw new Error('Le document sélectionné n’est plus disponible sur cet appareil.');
    const directory = new Directory(Paths.document, 'mboa-outbox');
    directory.create({ idempotent: true, intermediates: true });
    const destination = new File(directory, mediaId);
    await source.copy(destination);
    return destination.uri;
  }
  const response = await fetchSessionResource(uri);
  if (!response.ok) throw new Error('Impossible de conserver le document dans le navigateur.');
  const blob = await response.blob();
  if (blob.size === 0) throw new Error('Le document sélectionné est vide.');
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').put({ id: mediaId, blob });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver le document hors ligne.'));
  });
  return `${localDocumentPrefix}${mediaId}`;
}

export async function getPendingDocumentSource(uri: string): Promise<{ uri: string; blob?: Blob; size: number }> {
  if (Platform.OS !== 'web') {
    const file = new File(uri);
    if (!file.exists || file.size === null || file.size === 0) {
      throw new Error('Le document en attente est introuvable.');
    }
    return { uri, size: file.size };
  }
  if (!uri.startsWith(localDocumentPrefix)) {
    const response = await fetchSessionResource(uri);
    if (!response.ok) throw new Error('Impossible de lire le document sélectionné.');
    const blob = await response.blob();
    return { uri, blob, size: blob.size };
  }
  const id = uri.slice(localDocumentPrefix.length);
  const database = await openIndexedDb();
  const stored = await requestResult<{ id: string; blob: Blob } | undefined>(
    database.transaction('pending_media', 'readonly').objectStore('pending_media').get(id),
  );
  if (!stored || stored.blob.size === 0) throw new Error('Le document en attente est introuvable dans ce navigateur.');
  return { uri, blob: stored.blob, size: stored.blob.size };
}

export async function removePendingDocument(document: PendingDocument): Promise<void> {
  if (Platform.OS !== 'web') {
    const file = new File(document.uri);
    if (file.exists) file.delete();
    return;
  }
  if (!document.uri.startsWith(localDocumentPrefix)) return;
  const database = await openIndexedDb();
  const transaction = database.transaction('pending_media', 'readwrite');
  transaction.objectStore('pending_media').delete(document.uri.slice(localDocumentPrefix.length));
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de supprimer le document local.'));
  });
}

export async function cacheLocalMedia(key: string, sourceUri: string): Promise<void> {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key);
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    const directory = new Directory(Paths.cache, 'mboa-media');
    directory.create({ idempotent: true, intermediates: true });
    const destination = new File(directory, `${digest}.jpg`);
    await new File(sourceUri).copy(destination);
    await database.runAsync(
      `INSERT INTO media_cache(id, source_url, local_uri, size, cached_at)
       VALUES(?, '', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET local_uri=excluded.local_uri, size=excluded.size, cached_at=excluded.cached_at`,
      key,
      destination.uri,
      destination.size ?? 0,
      new Date().toISOString(),
    );
    return;
  }
  const source = await getPendingImageSource(sourceUri);
  const blob = source.blob;
  if (!blob) throw new Error('La miniature vidéo locale ne peut pas être lue.');
  const database = await openIndexedDb();
  const transaction = database.transaction('media_cache', 'readwrite');
  transaction.objectStore('media_cache').put({
    id: key,
    sourceUrl: '',
    blob,
    size: blob.size,
    cachedAt: new Date().toISOString(),
  });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver la miniature vidéo locale.'));
  });
}

export async function cacheSentConversationMedia(
  key: string,
  sourceUri: string,
  kind: 'image' | 'video',
): Promise<void> {
  if (Platform.OS !== 'web') {
    const file = new File(sourceUri);
    if (!file.exists || !file.size) throw new Error('Le média envoyé est introuvable localement.');
    const database = await getSqlite();
    const existing = await database.getFirstAsync<{ local_uri: string }>(
      'SELECT local_uri FROM media_cache WHERE id = ?',
      key,
    );
    if (existing && new File(existing.local_uri).exists) return;
    const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key);
    const directory = new Directory(Paths.cache, 'mboa-media');
    directory.create({ idempotent: true, intermediates: true });
    const extension = file.extension || (kind === 'video' ? '.mp4' : '.jpg');
    const destination = new File(directory, `${digest}${extension}`);
    if (destination.exists) destination.delete();
    await file.move(destination);
    await database.runAsync(
      `INSERT INTO media_cache(id, source_url, local_uri, size, cached_at)
       VALUES(?, '', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET source_url='', local_uri=excluded.local_uri,
         size=excluded.size, cached_at=excluded.cached_at`,
      key,
      destination.uri,
      destination.size,
      new Date().toISOString(),
    );
    return;
  }

  const source = kind === 'video'
    ? await getPendingVideoSource(sourceUri)
    : await getPendingImageSource(sourceUri);
  if (!source.blob || source.blob.size === 0) {
    throw new Error('Le média envoyé ne peut pas être conservé dans le cache local.');
  }
  const database = await openIndexedDb();
  const transaction = database.transaction('media_cache', 'readwrite');
  transaction.objectStore('media_cache').put({
    id: key,
    sourceUrl: '',
    blob: source.blob,
    size: source.blob.size,
    cachedAt: new Date().toISOString(),
  });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Impossible de conserver le média envoyé localement.'));
  });
}

export async function clearLocalData(): Promise<void> {
  if (Platform.OS !== 'web') {
    const database = await getSqlite();
    await database.withTransactionAsync(async () => {
      await database.execAsync('DELETE FROM conversations; DELETE FROM messages; DELETE FROM users; DELETE FROM sync_state; DELETE FROM outbox; DELETE FROM deletion_outbox; DELETE FROM conversation_state_outbox; DELETE FROM tombstones; DELETE FROM media_cache; DELETE FROM stories; DELETE FROM story_authors; DELETE FROM story_views; DELETE FROM story_outbox; DELETE FROM story_publish_outbox; DELETE FROM posts_cache; DELETE FROM post_comments_cache; DELETE FROM post_outbox; DELETE FROM report_outbox; DELETE FROM notified_messages;');
    });
  } else {
    const database = await openIndexedDb();
    const transaction = database.transaction(
      ['conversations', 'messages', 'users', 'sync_state', 'outbox', 'deletion_outbox', 'conversation_state_outbox', 'tombstones', 'media_cache', 'pending_media', 'stories', 'story_authors', 'story_views', 'story_outbox', 'story_publish_outbox', 'posts_cache', 'post_comments_cache', 'post_outbox', 'report_outbox'],
      'readwrite',
    );
    for (const storeName of ['conversations', 'messages', 'users', 'sync_state', 'outbox', 'deletion_outbox', 'conversation_state_outbox', 'tombstones', 'media_cache', 'pending_media', 'stories', 'story_authors', 'story_views', 'story_outbox', 'story_publish_outbox', 'posts_cache', 'post_comments_cache', 'post_outbox', 'report_outbox']) {
      transaction.objectStore(storeName).clear();
    }
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Impossible d’effacer les données locales.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Impossible d’effacer les données locales.'));
    });
  }
  for (const uri of objectUrls) URL.revokeObjectURL(uri);
  objectUrls.clear();
  pendingAudioObjectUrls.clear();
  pendingImageObjectUrls.clear();
  pendingVideoObjectUrls.clear();
  if (Platform.OS !== 'web') {
    const mediaDirectory = new Directory(Paths.cache, 'mboa-media');
    if (mediaDirectory.exists) mediaDirectory.delete();
    const outboxDirectory = new Directory(Paths.document, 'mboa-outbox');
    if (outboxDirectory.exists) outboxDirectory.delete();
  }
  notifyChanged();
}

export function releaseCachedMediaUri(uri: string): void {
  if (!objectUrls.delete(uri)) return;
  URL.revokeObjectURL(uri);
}

export type { LocalConversation };
