import { z } from 'zod';
import Constants from 'expo-constants';
import { File as ExpoFile, UploadType } from 'expo-file-system';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import { classifyApiError } from './errorClassification';
import i18n from '../i18n';
import type { LanguageCode } from '../i18n/languages';
import {
  normalizeStorySnapshot,
  storiesSyncSchema,
  storySchema,
} from './storySyncSchemas';
import { COOKIE_SESSION_ACCESS_TOKEN, useAuthStore } from '../store/auth';
import { fetchSessionResource, isSessionTerminated } from '../store/sessionLifecycle';
import { useSessionLifecycleStore } from '../store/sessionLifecycle';
import type {
  Story,
  StoryFeed,
  StorySyncSnapshot,
} from './storySyncSchemas';

export type {
  Story,
  StoryFeed,
  StoryGroup,
  StorySyncSnapshot,
} from './storySyncSchemas';

const userSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(3),
  displayName: z.string().min(1),
  phoneNumber: z.string().min(1).nullable(),
  language: z.enum(['fr', 'en']).default('fr'),
  emailMasked: z.string().nullable().default(null),
  emailVerified: z.boolean().default(false),
  isVerified: z.boolean().default(false),
  role: z.enum(['user', 'admin']).default('user'),
});

const sessionSchema = z.object({
  data: z.object({
    accessToken: z.string().min(1).optional(),
    cookieSession: z.literal(true).optional(),
    csrfToken: z.string().nullable().optional(),
    user: userSchema,
  }),
});
const webSessionSchema = z.object({
  data: z.object({
    user: userSchema.nullable(),
    csrfToken: z.string().nullable(),
  }),
});

const userResponseSchema = z.object({
  data: z.object({
    user: userSchema,
  }),
});
const profileSchema = userSchema.extend({
  about: z.string().nullable(),
  avatarUrl: z.string().url().nullable(),
});
const profileResponseSchema = z.object({
  data: z.object({ user: profileSchema }),
});

const errorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
  }),
  request_id: z.string().optional(),
});

const conversationSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['direct', 'group']),
  title: z.string().min(1),
  description: z.string().nullable().default(null),
  updatedAt: z.string().min(1),
  peerUserId: z.string().nullable(),
  peerIsVerified: z.boolean().default(false),
  lastMessage: z.string().nullable(),
  lastMessageAt: z.string().nullable(),
  lastMessageSenderId: z.string().nullable(),
  lastMessageStatus: z.enum(['sending', 'failed', 'sent', 'delivered', 'read']).optional(),
  myRole: z.enum(['member', 'admin']),
  memberCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  isPinned: z.preprocess(
    (value) => value === 1 ? true : value === 0 ? false : value,
    z.boolean().default(false),
  ),
  pinnedAt: z.string().nullable().optional(),
  isMuted: z.preprocess(
    (value) => value === 1 ? true : value === 0 ? false : value,
    z.boolean().default(false),
  ),
  isArchived: z.preprocess(
    (value) => value === 1 ? true : value === 0 ? false : value,
    z.boolean().default(false),
  ),
  isDeleted: z.preprocess(
    (value) => value === 1 ? true : value === 0 ? false : value,
    z.boolean().default(false),
  ),
  archivedAt: z.string().nullable().default(null),
  deletedAt: z.string().nullable().default(null),
  clearedBeforeAt: z.string().nullable().default(null),
  clearedBeforeSeq: z.number().int().nonnegative().default(0),
  lastMessageSeq: z.number().int().nonnegative().default(0),
  mutedUntil: z.number().int().nonnegative().nullable().default(null),
  avatarUrl: z.preprocess(
    (value) => value === '' ? null : value,
    z.string().url().nullable().default(null),
  ),
  avatarVersion: z.number().int().nonnegative().default(0),
  groupInfoPermission: z.enum(['admins', 'members']).default('admins'),
});
const groupAvatarEventSchema = z.object({
  avatarVersion: z.number().int().positive(),
  action: z.enum(['changed', 'removed']),
  createdAt: z.string(),
  actorName: z.string(),
  systemMessage: z.string(),
});
const groupAvatarUpdateResponseSchema = z.object({
  data: z.object({
    avatarKey: z.string().uuid().nullable(),
    avatarUrl: z.string().url().nullable(),
    avatarVersion: z.number().int().nonnegative(),
    groupInfoPermission: z.enum(['admins', 'members']).optional(),
    systemMessage: z.string().optional(),
  }),
});

const groupParticipantSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  isVerified: z.boolean().default(false),
  phoneNumber: z.string().min(1).nullable(),
  role: z.enum(['member', 'admin']),
  joinedAt: z.string().optional(),
});

const groupParticipantsResponseSchema = z.object({
  data: z.object({
    participants: z.array(groupParticipantSchema),
    isAdmin: z.boolean(),
  }),
});
const userSearchResponseSchema = z.object({
  data: z.object({
    users: z.array(z.object({
      id: z.string().min(1),
      username: z.string().min(3),
      displayName: z.string().min(1),
      isVerified: z.boolean().default(false),
      role: z.enum(['user', 'admin']).default('user'),
      avatarUrl: z.string().url().nullable(),
    })),
  }),
});
const userByUsernameResponseSchema = z.object({
  data: z.object({
    user: z.object({
      id: z.string().min(1),
      username: z.string().min(3),
      displayName: z.string().min(1),
      isVerified: z.boolean(),
      role: z.enum(['user', 'admin']),
      avatarUrl: z.string().url().nullable(),
    }),
  }),
});
const adminUsersResponseSchema = z.object({
  data: z.object({ users: z.array(z.object({
    id: z.string(),
    username: z.string(),
    displayName: z.string(),
    avatarUrl: z.string().url().nullable(),
    isVerified: z.boolean(),
    role: z.enum(['user', 'admin']),
  })) }),
});
const adminStoriesResponseSchema = z.object({
  data: z.object({
    stories: z.array(z.object({
      id: z.string(),
      userId: z.string(),
      displayName: z.string(),
      isVerified: z.boolean(),
      avatarUrl: z.string().nullable(),
      type: z.enum(['photo', 'video', 'text']),
      text: z.string().nullable(),
      caption: z.string().nullable(),
      mediaUrl: z.string().url().nullable(),
      backgroundColor: z.string().nullable(),
      pattern: z.enum(['none', 'adinkra']).nullable(),
      font: z.enum(['sans', 'serif', 'rounded']).nullable(),
      durationSeconds: z.number().nullable(),
      createdAt: z.string(),
      expiresAt: z.string(),
      viewed: z.boolean(),
      viewCount: z.number(),
    })),
  }),
});
const adminGroupsResponseSchema = z.object({
  data: z.object({ groups: z.array(z.object({
    id: z.string(),
    title: z.string(),
    memberCount: z.number().int().nonnegative(),
  })) }),
});
const adminReportSchema = z.object({
  id: z.string(),
  reporterId: z.string(),
  reporterUsername: z.string(),
  targetType: z.enum(['user', 'post', 'comment', 'story', 'message']),
  targetId: z.string(),
  targetUserId: z.string().nullable(),
  targetUsername: z.string(),
  targetDisplayName: z.string(),
  targetAvatarUrl: z.string().nullable(),
  reason: z.string(),
  comment: z.string().nullable(),
  conversationId: z.string().nullable(),
  blockAfter: z.boolean(),
  appVersion: z.string(),
  platform: z.enum(['android', 'ios', 'web']),
  status: z.enum(['new', 'in_progress', 'treated']),
  duplicateCount: z.number().int().positive(),
  createdAt: z.string(),
});
const adminReportsResponseSchema = z.object({
  data: z.object({ reports: z.array(adminReportSchema) }),
});
const adminReportDetailResponseSchema = z.object({
  data: z.object({
    report: adminReportSchema.extend({ evidenceMessages: z.unknown() }),
  }),
});
const reportCreateResponseSchema = z.object({
  data: z.object({ reportId: z.string(), merged: z.boolean() }),
});
const blockedContactSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  isVerified: z.boolean().default(false),
  avatarUrl: z.string().url().nullable(),
  createdAt: z.string(),
});
const blocksPageSchema = z.object({
  data: z.object({
    blocks: z.array(blockedContactSchema),
    nextCursor: z.string().nullable(),
  }),
});
const postMediaSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['image', 'video']),
  mimeType: z.string(),
  size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  durationSeconds: z.number().int().nullable(),
  url: z.string().url(),
  thumbnailUrl: z.string().url().nullable(),
});
const postSchema = z.object({
  id: z.string().min(1),
  authorId: z.string().min(1),
  displayName: z.string(),
  username: z.string(),
  avatarUrl: z.string().url().nullable(),
  isVerified: z.boolean(),
  isOfficial: z.boolean(),
  body: z.string().nullable(),
  caption: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  likeCount: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  shareCount: z.number().int().nonnegative().default(0),
  originalPostId: z.string().nullable().default(null),
  originalPost: z.unknown().nullable().default(null),
  isLiked: z.boolean(),
  media: z.array(postMediaSchema),
});
const postsPageSchema = z.object({
  data: z.object({ posts: z.array(postSchema), nextCursor: z.string().nullable() }),
});
const postOneSchema = z.object({ data: z.object({ post: postSchema }) });
const postCommentSchema = z.object({
  id: z.string(),
  authorId: z.string(),
  body: z.string(),
  createdAt: z.string(),
  displayName: z.string().optional(),
  username: z.string().optional(),
  avatarUrl: z.string().url().nullable().optional(),
  isVerified: z.boolean().optional(),
});
const postCommentsSchema = z.object({ data: z.object({ comments: z.array(postCommentSchema) }) });
const postLikesSchema = z.object({
  data: z.object({ users: z.array(z.object({
    id: z.string(), displayName: z.string(), username: z.string(),
    avatarUrl: z.string().url().nullable(), isVerified: z.boolean(),
  })) }),
});
const messageMediaSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['image', 'video', 'audio', 'document']),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationSeconds: z.number().nullable(),
  waveform: z.array(z.number().min(0).max(1)).length(40).nullable(),
  fileName: z.string().nullable(),
  caption: z.string().nullable(),
  sortOrder: z.number().int().nonnegative(),
  thumbAvailable: z.boolean(),
});
const pendingAudioSchema = z.object({
  uri: z.string().min(1),
  durationSeconds: z.number().positive().max(300),
  waveform: z.array(z.number().min(0).max(1)).length(40),
});
const pendingImageSchema = z.object({
  uri: z.string().min(1),
  mimeType: z.literal('image/jpeg'),
  fileName: z.string().min(1),
  size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
const pendingVideoSchema = z.object({
  uri: z.string().min(1),
  thumbnailUri: z.string().min(1),
  mimeType: z.enum(['video/mp4', 'video/quicktime', 'video/webm']),
  fileName: z.string().min(1),
  size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  durationSeconds: z.number().int().positive().max(180),
});
const pendingDocumentSchema = z.object({
  uri: z.string().min(1),
  mimeType: z.string().min(1),
  fileName: z.string().min(1),
  size: z.number().int().positive().max(50 * 1024 * 1024),
});
const messageSchema = z.object({
  id: z.string().min(1),
  clientMessageId: z.string().uuid().optional(),
  conversationId: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  senderId: z.string().min(1),
  text: z.string(),
  type: z.enum(['text', 'audio', 'image', 'video', 'document', 'album']).optional(),
  media: z.array(messageMediaSchema).optional(),
  listened: z.boolean().optional(),
  pendingAudio: pendingAudioSchema.optional(),
  pendingImages: z.array(pendingImageSchema).max(10).optional(),
  pendingVideo: pendingVideoSchema.optional(),
  pendingDocument: pendingDocumentSchema.optional(),
  createdAt: z.string().min(1),
  status: z.enum(['sending', 'failed', 'sent', 'delivered', 'read']).default('sent'),
  deletedForAll: z.boolean().optional(),
  deletedByUserId: z.string().optional(),
  replyTo: z.object({
    id: z.string(),
    text: z.string(),
    senderId: z.string(),
    deletedForAll: z.boolean().optional(),
  }).nullable().default(null),
  storyPreview: z.object({
    id: z.string().min(1),
    type: z.enum(['photo', 'video', 'text']),
    text: z.string().nullable(),
    caption: z.string().nullable(),
    backgroundColor: z.string().nullable(),
  }).nullable().default(null),
  sharedPostId: z.string().nullable().optional(),
  reactions: z.array(z.object({
    emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
    userId: z.string(),
  })).default([]),
});

const syncEventSchema = z.union([
  z.object({
    cursor: z.number().int().nonnegative(),
    entity: z.literal('conversation'),
    action: z.literal('upsert'),
    data: conversationSchema,
  }),
  z.object({
    cursor: z.number().int().nonnegative(),
    entity: z.literal('conversation'),
    action: z.literal('delete'),
    data: z.object({ id: z.string() }),
  }),
  z.object({
    cursor: z.number().int().nonnegative(),
    entity: z.literal('message'),
    action: z.literal('upsert'),
    data: messageSchema,
  }),
  z.object({
    cursor: z.number().int().nonnegative(),
    entity: z.literal('message'),
    action: z.literal('delete'),
    data: z.object({ id: z.string(), conversationId: z.string() }),
  }),
  z.object({
    cursor: z.number().int().nonnegative(),
    entity: z.literal('user'),
    action: z.literal('upsert'),
    data: z.object({
      id: z.string(),
      username: z.string(),
      displayName: z.string(),
      isVerified: z.boolean().default(false),
      avatarUrl: z.string().nullable(),
      keepArchived: z.boolean().default(true),
      language: z.enum(['fr', 'en']).default('fr'),
    }),
  }),
]);

const statusSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  displayName: z.string().min(1),
  isVerified: z.boolean().default(false),
  avatarUrl: z.string().nullable(),
  text: z.string().nullable(),
  mediaType: z.enum(['image', 'video']).nullable(),
  mediaUrl: z.string().url().nullable(),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

const statusGroupSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  isVerified: z.boolean().default(false),
  avatarUrl: z.string().nullable(),
  statuses: z.array(statusSchema),
});
const storyPrivacySchema = z.object({
  data: z.object({
    mode: z.enum(['contacts', 'except', 'selected']),
    members: z.array(z.object({
      id: z.string(),
      displayName: z.string().nullable(),
      isVerified: z.boolean().default(false),
      avatarUrl: z.string().nullable(),
    })),
  }),
});
const storyContactsSchema = z.object({
  data: z.object({
    contacts: z.array(z.object({
      id: z.string(),
      displayName: z.string(),
      isVerified: z.boolean().default(false),
      avatarUrl: z.string().nullable(),
    })),
  }),
});

const statusesResponseSchema = z.object({
  data: z.object({
    myStatuses: z.array(statusSchema),
    users: z.array(statusGroupSchema),
  }),
});

const socketEventPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message_ack'),
    data: z.object({
      clientMessageId: z.string().uuid().optional(),
      message: messageSchema,
      serverReceivedAt: z.number().int().nonnegative(),
      acknowledgedAt: z.number().int().nonnegative(),
      timings: z.object({
        validationMs: z.number().nonnegative(),
        writeMs: z.number().nonnegative(),
        recordReadMs: z.number().nonnegative(),
      }),
    }),
  }),
  z.object({
    type: z.literal('message'),
    data: messageSchema.extend({
      clientMessageId: z.string().uuid().optional(),
    }),
  }),
  z.object({
    type: z.literal('message_status'),
    data: z.object({
      conversationId: z.string().min(1),
      messageId: z.string().min(1),
      clientMessageId: z.string().uuid(),
      status: z.literal('failed'),
    }),
  }),
  z.object({
    type: z.literal('error'),
    data: z.object({
      code: z.string().min(1),
      message: z.string().min(1),
      clientMessageId: z.string().uuid().optional(),
    }),
  }),
  z.object({
    type: z.literal('presence'),
    data: z.object({
      userId: z.string().min(1),
      online: z.boolean(),
      lastSeenAt: z.string().nullable().optional(),
      conversationId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('typing'),
    data: z.object({
      userId: z.string().min(1),
      isTyping: z.boolean(),
      conversationId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('receipt'),
    data: z.object({
      conversationId: z.string(),
      userId: z.string(),
      throughMessageId: z.string(),
      status: z.enum(['delivered', 'read']),
      source: z.enum(['websocket', 'resync']).optional(),
      deliveredSeq: z.number().int().nonnegative().optional(),
      readSeq: z.number().int().nonnegative().optional(),
    }),
  }),
  z.object({
    type: z.literal('receipt_ack'),
    data: z.object({
      conversationId: z.string(),
      throughSeq: z.number().int().positive(),
      status: z.enum(['delivered', 'read']),
      recorded: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal('message_deleted'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      messageIds: z.array(z.string()).min(1).max(100).optional(),
      userId: z.string(),
      scope: z.enum(['me', 'all']),
      targetUserId: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('reaction'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      userId: z.string(),
      emoji: z.enum(['❤️', '😂', '👍', '🙏', '😮', '😢']),
    }),
  }),
  z.object({
    type: z.literal('listened'),
    data: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      userId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('group_updated'),
    data: z.object({
      conversationId: z.string(),
      avatarKey: z.string().uuid().nullable(),
      avatarUrl: z.string().url().nullable(),
      avatarVersion: z.number().int().nonnegative(),
      actorId: z.string(),
      actorName: z.string(),
      action: z.enum(['changed', 'removed']),
      systemMessage: z.string(),
      createdAt: z.string(),
    }),
  }),
  z.object({
    type: z.literal('blocks_updated'),
    data: z.object({
      userId: z.string().min(1),
      blockedUserId: z.string().min(1),
      action: z.enum(['blocked', 'unblocked']),
    }),
  }),
  z.object({
    type: z.literal('story_feed_changed'),
    data: z.object({}),
  }),
  z.object({
    type: z.enum(['conversation_state_changed', 'conversation_restored']),
    data: z.object({
      conversationId: z.string().min(1),
      archived: z.boolean(),
      pinned: z.boolean(),
      pinnedAt: z.string().nullable().default(null),
      mutedUntil: z.number().int().nonnegative().nullable(),
      deletedAt: z.string().nullable(),
      clearedBeforeSeq: z.number().int().nonnegative(),
    }),
  }),
  z.object({
    type: z.literal('ready'),
    data: z.object({
      protocolVersion: z.literal(2).optional(),
      lastSequence: z.number().int().nonnegative().safe(),
      serverTime: z.number().int().nonnegative().safe().optional(),
    }),
  }),
  z.object({
    type: z.literal('resync_required'),
    data: z.object({
      protocolVersion: z.literal(2).optional(),
      lastSequence: z.number().int().nonnegative().safe(),
      serverTime: z.number().int().nonnegative().safe().optional(),
    }),
  }),
  z.object({
    type: z.literal('clock'),
    data: z.object({ serverTime: z.number().int().nonnegative().safe() }),
  }),
  z.object({
    type: z.literal('pong'),
    data: z.object({ protocolVersion: z.literal(2).optional() }),
  }),
]);
const socketEventSchema = socketEventPayloadSchema.and(z.object({
  eventId: z.string().min(1).max(200).optional(),
  sequence: z.number().int().positive().safe().optional(),
  protocolVersion: z.literal(2).optional(),
}));

export type Conversation = z.infer<typeof conversationSchema>;
export type ConversationStatePatch = {
  archived?: boolean;
  pinned?: boolean;
  muted_until?: number | null;
};
export type GroupParticipant = z.infer<typeof groupParticipantSchema>;
export type ConversationMessage = z.infer<typeof messageSchema>;
export type StatusUpdate = z.infer<typeof statusSchema>;
export type StatusGroup = z.infer<typeof statusGroupSchema>;
export type StoryPrivacy = z.infer<typeof storyPrivacySchema>['data'];
export type ConversationSocketEvent = z.infer<typeof socketEventSchema>;
export type ConversationPage = { conversations: Conversation[]; nextCursor: string | null };
export type ApiUser = z.infer<typeof userSchema>;
export type SearchUser = z.infer<typeof userSearchResponseSchema>['data']['users'][number];
export type BlockedContact = z.infer<typeof blockedContactSchema>;
export type Post = z.infer<typeof postSchema>;
export type PostMedia = z.infer<typeof postMediaSchema>;
export type PostComment = z.infer<typeof postCommentSchema>;
export type AdminReport = z.infer<typeof adminReportSchema>;
export type ReportEvidenceMessage = {
  id: string;
  senderId: string;
  text: string;
  createdAt: string;
  media: Array<{
    id: string;
    type: 'image' | 'video' | 'audio' | 'document';
    mimeType: string;
    fileName: string | null;
    caption: string | null;
  }>;
};
export type ReportSubmission = {
  idempotencyKey: string;
  targetType: 'user' | 'post' | 'comment' | 'story' | 'message';
  targetId: string;
  reason: 'spam' | 'harassment_threats' | 'inappropriate_sexual' | 'scam_fraud' | 'impersonation' | 'illegal_content' | 'other';
  comment: string | null;
  conversationId: string | null;
  blockAfter: boolean;
  attachMessages: boolean;
  evidenceMessages?: ReportEvidenceMessage[];
  appVersion: string;
  platform: 'android' | 'ios' | 'web';
};
export type AuthSession = {
  accessToken: string;
  user: ApiUser;
  csrfToken: string | null;
};

export class ApiClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export type ClientActionName = 'story-publish' | 'profile-update' | 'profile-avatar';
export type ClientActionDiagnostic = {
  id: string;
  name: ClientActionName;
};

type ClientActionDiagnosticDetails = {
  method?: string;
  path?: string;
  requestNumber?: number;
  requestCount?: number;
  status?: number;
  requestId?: string;
  durationMs?: number;
  code?: string;
  errorName?: string;
  outcome?: string;
  progress?: number;
};

const actionRequestCounts = new Map<string, number>();
const activeRequestControllers = new Set<AbortController>();
const activeUploadRequests = new Set<XMLHttpRequest>();

export function cancelInFlightApiRequests(): void {
  for (const controller of activeRequestControllers) controller.abort();
  for (const upload of activeUploadRequests) upload.abort();
}

export function trackClientUpload<T extends XMLHttpRequest>(upload: T): T {
  activeUploadRequests.add(upload);
  upload.addEventListener('loadend', () => activeUploadRequests.delete(upload), { once: true });
  if (isSessionTerminated()) upload.abort();
  return upload;
}

export function beginClientAction(name: ClientActionName): ClientActionDiagnostic {
  const action = { id: __DEV__ ? Crypto.randomUUID() : '', name };
  if (__DEV__) actionRequestCounts.set(action.id, 0);
  logClientAction(action, 'action-start');
  return action;
}

export function logClientAction(
  action: ClientActionDiagnostic,
  stage: string,
  details: ClientActionDiagnosticDetails = {},
): void {
  if (!__DEV__) return;
  console.info('[action-diagnostic]', {
    actionId: action.id,
    action: action.name,
    stage,
    at: new Date().toISOString(),
    ...details,
  });
}

export function finishClientAction(
  action: ClientActionDiagnostic,
  outcome: 'success' | 'error' | 'cancelled',
): void {
  const requestCount = actionRequestCounts.get(action.id) ?? 0;
  logClientAction(action, 'action-finished', { outcome, requestCount });
  actionRequestCounts.delete(action.id);
}

function beginActionRequest(
  action: ClientActionDiagnostic | undefined,
  method: string,
  path: string,
): number | undefined {
  if (!__DEV__ || !action) return undefined;
  const requestNumber = (actionRequestCounts.get(action.id) ?? 0) + 1;
  actionRequestCounts.set(action.id, requestNumber);
  logClientAction(action, 'request-sent', {
    method,
    path: diagnosticPath(path),
    requestNumber,
  });
  return requestNumber;
}

const sensitiveDiagnosticKeys = /^(authorization|access[_-]?token|refresh[_-]?token|token|password|secret|signature|upload[_-]?url|uri|phone[_-]?number|email|username|display[_-]?name|about|text|body|caption|file[_-]?name|media[_-]?url|avatar[_-]?url|user[_-]?id|conversation[_-]?id|story[_-]?id|media[_-]?id)$/i;

function sanitizeDiagnosticValue(value: unknown, key?: string): unknown {
  if (key && sensitiveDiagnosticKeys.test(key)) return '[redacted]';
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, '$1?[redacted]')
      .replace(/(\/api\/me\/avatar-upload\/)[^/?\s"'<>]+/gi, '$1[token]')
      .replace(/(\/api\/stories\/upload\/)[^/?\s"'<>]+/gi, '$1[story-id]')
      .replace(/([?&](?:signature|token|access_token)=)[^&\s]+/gi, '$1[redacted]');
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeDiagnosticValue(item));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        sanitizeDiagnosticValue(entryValue, entryKey),
      ]),
    );
  }
  return value;
}

function serializeDiagnosticValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const serialized = JSON.stringify(sanitizeDiagnosticValue(value));
    return serialized.length > 4_000 ? `${serialized.slice(0, 4_000)}…` : serialized;
  } catch {
    return '[unavailable]';
  }
}

function diagnosticPath(path: string): string {
  return path
    .replace(/(\/api\/me\/avatar-upload\/)[^/]+/i, '$1[token]')
    .replace(/(\/api\/stories\/upload\/)[^/]+/i, '$1[story-id]');
}

function logUploadDiagnostic(input: {
  path: string;
  status?: number;
  requestId?: string;
  durationMs: number;
  body?: string;
  error?: unknown;
}): void {
  if (!__DEV__) return;
  let responseBody: unknown = input.body;
  if (input.body) {
    try {
      responseBody = JSON.parse(input.body) as unknown;
    } catch {
      responseBody = input.body;
    }
  }
  console.info('[api-upload]', {
    method: 'PUT',
    path: diagnosticPath(input.path),
    status: input.status,
    requestId: input.requestId,
    durationMs: input.durationMs,
    responseBody: serializeDiagnosticValue(responseBody),
    error: input.error instanceof Error
      ? {
          name: input.error.name,
          message: sanitizeDiagnosticValue(input.error.message),
          stack: sanitizeDiagnosticValue(input.error.stack),
        }
      : input.error === undefined
        ? undefined
        : sanitizeDiagnosticValue(String(input.error)),
  });
}

export function reportUnexpectedClientError(
  error: unknown,
  operation: string,
  context?: { componentStack?: string | null },
): string {
  if (isSessionTerminated()) return '';
  const incidentId = Crypto.randomUUID();
  const errorDetails = error instanceof Error
    ? {
        errorName: error.name,
        errorMessage: sanitizeDiagnosticValue(error.message),
        errorStack: sanitizeDiagnosticValue(error.stack),
      }
    : {
        errorName: 'UnknownError',
        errorMessage: sanitizeDiagnosticValue(String(error)),
      };
  console.error('Unexpected client operation failure.', {
    incidentId,
    operation,
    code: error instanceof ApiClientError ? error.code : undefined,
    status: error instanceof ApiClientError ? error.status : undefined,
    requestId: error instanceof ApiClientError ? error.requestId : undefined,
    ...errorDetails,
    componentStack: sanitizeDiagnosticValue(context?.componentStack),
  });
  return incidentId;
}

export function getApiErrorMessage(error: unknown, operation: string): string {
  if (isSessionTerminated()) return '';
  const category = classifyApiError(error);
  if (category === 'network') return '';
  if (error instanceof ApiClientError) {
    const translationKey = `api.${error.code}`;
    if (i18n.exists(translationKey, { ns: 'errors' })) {
      return i18n.t(translationKey, { ns: 'errors' });
    }
    if (category === 'expected') {
      return i18n.resolvedLanguage === 'fr'
        ? error.message
        : i18n.t('unexpected', { ns: 'errors' });
    }
  }
  const incidentId = reportUnexpectedClientError(error, operation);
  const referenceId = error instanceof ApiClientError ? error.requestId : undefined;
  return i18n.t('unexpectedReference', {
    ns: 'errors',
    reference: referenceId ?? incidentId,
  });
}

export function parseConversationSocketEvent(value: unknown): ConversationSocketEvent | null {
  const result = socketEventSchema.safeParse(value);
  if (!result.success) return null;
  if (result.data.type !== 'message_ack') return result.data;

  const clientMessageId = result.data.data.clientMessageId
    ?? result.data.data.message.clientMessageId;
  if (!clientMessageId) return null;
  return {
    ...result.data,
    data: { ...result.data.data, clientMessageId },
  };
}

function getApiBaseUrl(): string {
  const configuredUrl = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (!configuredUrl) {
    throw new ApiClientError(
      'API_URL_NOT_CONFIGURED',
      'Configure EXPO_PUBLIC_API_URL pour connecter mboa au serveur.',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(configuredUrl);
  } catch {
    throw new ApiClientError('INVALID_API_URL', 'EXPO_PUBLIC_API_URL doit être une URL valide.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ApiClientError('INVALID_API_URL', 'EXPO_PUBLIC_API_URL doit utiliser HTTP ou HTTPS.');
  }
  return parsedUrl.toString().replace(/\/+$/, '');
}

function normalizeAuthSession(
  result: z.infer<typeof sessionSchema>['data'],
): AuthSession {
  const accessToken = result.accessToken
    ?? (Platform.OS === 'web' && result.cookieSession
      ? COOKIE_SESSION_ACCESS_TOKEN
      : null);
  if (!accessToken) {
    throw new ApiClientError('INVALID_RESPONSE', 'Le serveur n’a pas créé de session valide.');
  }
  const csrfToken = result.csrfToken ?? null;
  if (Platform.OS === 'web') useAuthStore.getState().setCsrfToken(csrfToken);
  return { accessToken, csrfToken, user: result.user };
}

function isApiUploadUrl(url: string): boolean {
  return Platform.OS === 'web' && new URL(url).origin === new URL(getApiBaseUrl()).origin;
}

function configureWebUploadRequest(xhr: XMLHttpRequest, url: string): void {
  if (!isApiUploadUrl(url)) return;
  xhr.withCredentials = true;
  const csrfToken = useAuthStore.getState().csrfToken;
  if (csrfToken) xhr.setRequestHeader('X-CSRF-Token', csrfToken);
}

export async function probeApiConnectivity(): Promise<boolean> {
  const controller = new AbortController();
  activeRequestControllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetchSessionResource(`${getApiBaseUrl()}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    return response.ok;
  } catch (error) {
    if (
      controller.signal.aborted
      || error instanceof TypeError
      || (error instanceof Error && error.name === 'AbortError')
    ) {
      return false;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    activeRequestControllers.delete(controller);
  }
}

async function request<T>(
  path: string,
  schema: z.ZodType<{ data: T }>,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: object | FormData;
    accessToken?: string;
    signal?: AbortSignal;
    onResponse?: (response: Response) => void;
    diagnosticAction?: ClientActionDiagnostic;
  } = {},
): Promise<T> {
  if (isSessionTerminated()) {
    throw new ApiClientError('REQUEST_ABORTED', 'La session est terminée.', 0);
  }
  const headers = new Headers({
    Accept: 'application/json',
    'Accept-Language': i18n.language,
  });
  if (options.body !== undefined && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.accessToken) headers.set('Authorization', `Bearer ${options.accessToken}`);

  const method = options.method ?? 'GET';
  if (Platform.OS === 'web' && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrfToken = useAuthStore.getState().csrfToken;
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
  }
  const requestUrl = `${getApiBaseUrl()}${path}`;
  const parsedRequestUrl = new URL(requestUrl);
  const requestPath = parsedRequestUrl.pathname;
  const requestOrigin = parsedRequestUrl.origin;
  const startedAt = Date.now();
  const actionRequestNumber = beginActionRequest(options.diagnosticAction, method, requestPath);
  const controller = new AbortController();
  activeRequestControllers.add(controller);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 20_000);
  const abortRequest = () => controller.abort();
  options.signal?.addEventListener('abort', abortRequest, { once: true });
  if (options.signal?.aborted) controller.abort();
  let responseStatus: number | undefined;
  let responseRequestId: string | undefined;
  let responseBody: unknown;
  let requestError: unknown;

  try {
    let response: Response;
    try {
      response = await fetchSessionResource(requestUrl, {
        method,
        headers,
        body: options.body === undefined
          ? undefined
          : options.body instanceof FormData
            ? options.body
            : JSON.stringify(options.body),
        credentials: Platform.OS === 'web' ? 'include' : 'omit',
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new ApiClientError('REQUEST_TIMEOUT', 'Le serveur met trop de temps à répondre.', 408);
      }
      if (controller.signal.aborted) {
        throw new ApiClientError('REQUEST_ABORTED', 'La requête a été interrompue.', 0);
      }
      if (error instanceof TypeError) {
        throw new ApiClientError(
          'NETWORK_ERROR',
          'Impossible de joindre le serveur. Vérifie ta connexion puis réessaie.',
        );
      }
      throw error;
    }
    responseStatus = response.status;
    responseRequestId = response.headers.get('X-Request-ID') ?? response.headers.get('cf-ray') ?? undefined;
    if (options.diagnosticAction) {
      logClientAction(options.diagnosticAction, 'http-response', {
        requestNumber: actionRequestNumber,
        status: responseStatus,
        requestId: responseRequestId,
        durationMs: Date.now() - startedAt,
      });
    }
    options.onResponse?.(response);

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (options.diagnosticAction) {
        logClientAction(options.diagnosticAction, 'response-read-failed', {
          requestNumber: actionRequestNumber,
          status: response.status,
          requestId: responseRequestId,
          durationMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
      if (timedOut) {
        throw new ApiClientError('REQUEST_TIMEOUT', 'Le serveur met trop de temps à répondre.', 408, responseRequestId);
      }
      if (controller.signal.aborted) {
        throw new ApiClientError('REQUEST_ABORTED', 'La requête a été interrompue.', 0, responseRequestId);
      }
      if (error instanceof SyntaxError) {
        throw new ApiClientError(
          'INVALID_RESPONSE',
          'Le serveur a renvoyé une réponse illisible.',
          response.status,
          responseRequestId,
        );
      }
      if (error instanceof TypeError) {
        throw new ApiClientError(
          'NETWORK_ERROR',
          'Impossible de terminer la requête réseau.',
          response.status,
          responseRequestId,
        );
      }
      throw error;
    }
    responseBody = payload;
    if (options.diagnosticAction) {
      logClientAction(options.diagnosticAction, 'response-read', {
        requestNumber: actionRequestNumber,
        status: responseStatus,
        requestId: responseRequestId,
        durationMs: Date.now() - startedAt,
      });
    }
    if (!responseRequestId) {
      const requestIdPayload = z.object({ request_id: z.string().optional() }).safeParse(payload);
      if (requestIdPayload.success) responseRequestId = requestIdPayload.data.request_id;
    }

    if (!response.ok) {
      const errorResponse = errorResponseSchema.safeParse(payload);
      if (errorResponse.success) {
        if (errorResponse.data.error.code === 'ACCOUNT_DELETED') {
          useSessionLifecycleStore.getState().reportRemoteAccountDeletion();
        }
        throw new ApiClientError(
          errorResponse.data.error.code,
          errorResponse.data.error.message,
          response.status,
          responseRequestId,
        );
      }
      throw new ApiClientError(
        'API_ERROR',
        'La requête n’a pas abouti. Réessaie dans un instant.',
        response.status,
        responseRequestId,
      );
    }

    const parsedResponse = schema.safeParse(payload);
    if (!parsedResponse.success) {
      if (options.diagnosticAction) {
        logClientAction(options.diagnosticAction, 'response-validation-failed', {
          requestNumber: actionRequestNumber,
          status: responseStatus,
          requestId: responseRequestId,
        });
      }
      console.error(
        'API response did not match its schema.',
        parsedResponse.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      );
      throw new ApiClientError(
        'INVALID_RESPONSE',
        'Le serveur a renvoyé des données inattendues.',
        response.status,
        responseRequestId,
      );
    }
    if (options.diagnosticAction) {
      logClientAction(options.diagnosticAction, 'response-validation-finished', {
        requestNumber: actionRequestNumber,
        status: responseStatus,
        requestId: responseRequestId,
      });
    }
    return parsedResponse.data.data;
  } catch (error) {
    requestError = error;
    if (options.diagnosticAction) {
      logClientAction(options.diagnosticAction, 'request-failed', {
        requestNumber: actionRequestNumber,
        status: responseStatus,
        requestId: responseRequestId,
        durationMs: Date.now() - startedAt,
        code: error instanceof ApiClientError ? error.code : undefined,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
    throw error;
  } finally {
    if (__DEV__) {
      console.info('[api-request]', {
        method,
        url: `${requestOrigin}${requestPath}`,
        path: requestPath,
        status: responseStatus,
        requestId: responseRequestId,
        durationMs: Date.now() - startedAt,
        requestBody: options.body instanceof FormData
          ? '[FormData omitted]'
          : serializeDiagnosticValue(options.body),
        responseBody: serializeDiagnosticValue(responseBody),
        error: requestError instanceof Error
          ? {
              name: requestError.name,
              message: sanitizeDiagnosticValue(requestError.message),
              stack: sanitizeDiagnosticValue(requestError.stack),
            }
          : requestError === undefined
            ? undefined
            : String(requestError),
      });
    }
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abortRequest);
    activeRequestControllers.delete(controller);
  }
}

function normalizePhoneNumber(phoneNumber: string): string {
  const withoutSeparators = phoneNumber.trim().replace(/[\s()-]/g, '');
  return withoutSeparators.startsWith('+') ? withoutSeparators : `+${withoutSeparators}`;
}

function mayHaveCommitted(error: unknown): boolean {
  if (!(error instanceof ApiClientError)) return true;
  return error.status === undefined
    || error.status === 0
    || error.status === 408
    || error.status < 400
    || error.status >= 500;
}

async function findPublishedStory(storyId: string, accessToken: string): Promise<Story | null> {
  const data = await request(`/api/stories/feed?since=0`, storiesSyncSchema, { accessToken });
  return normalizeStorySnapshot(data).myStories.find((story) => story.id === storyId) ?? null;
}

async function uploadStoryBlob(
  uri: string,
  file: Blob | undefined,
  uploadUrl: string,
  contentType: string,
  maxBytes: number,
  onProgress: (progress: number) => void,
  diagnosticAction?: ClientActionDiagnostic,
  signal?: AbortSignal,
): Promise<{ status: number; body: string; requestId?: string }> {
  const path = new URL(uploadUrl).pathname;
  const startedAt = Date.now();
  let actionRequestNumber: number | undefined;
  if (Platform.OS !== 'web') {
    const nativeFile = new ExpoFile(uri);
    if (!nativeFile.exists) {
      throw new ApiClientError('STORY_MEDIA_READ_FAILED', 'Le média sélectionné est introuvable.');
    }
    if (nativeFile.size !== null && nativeFile.size > maxBytes) {
      throw new ApiClientError('STORY_MEDIA_TOO_LARGE', 'Le média dépasse la limite autorisée.');
    }
    actionRequestNumber = beginActionRequest(diagnosticAction, 'PUT', path);
    try {
      const result = await nativeFile.upload(uploadUrl, {
        httpMethod: 'PUT',
        uploadType: UploadType.BINARY_CONTENT,
        mimeType: contentType,
        headers: { 'Content-Type': contentType },
        signal,
        onProgress: ({ bytesSent, totalBytes }) => {
          if (totalBytes > 0) onProgress(Math.min(100, Math.round((bytesSent / totalBytes) * 100)));
        },
      });
      const requestId = result.headers['x-request-id'] ?? result.headers['X-Request-ID'];
      logUploadDiagnostic({
        path,
        status: result.status,
        requestId,
        durationMs: Date.now() - startedAt,
        body: result.body,
      });
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'http-response', {
          requestNumber: actionRequestNumber,
          status: result.status,
          requestId,
          durationMs: Date.now() - startedAt,
        });
        logClientAction(diagnosticAction, 'response-read', {
          requestNumber: actionRequestNumber,
          status: result.status,
          requestId,
          durationMs: Date.now() - startedAt,
        });
      }
      return { status: result.status, body: result.body, requestId };
    } catch (error) {
      if (signal?.aborted) throw error;
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'request-failed', {
          requestNumber: actionRequestNumber,
          durationMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
      logUploadDiagnostic({
        path,
        durationMs: Date.now() - startedAt,
        error,
      });
      console.error('Impossible d’envoyer le média de la story.', error);
      throw new ApiClientError('STORY_MEDIA_UPLOAD_FAILED', 'Impossible d’envoyer le média. Vérifie ta connexion.');
    }
  }

  let blob = file;
  if (!blob) {
    try {
      const response = await fetchSessionResource(uri, { signal });
      if (!response.ok) {
        throw new ApiClientError('STORY_MEDIA_READ_FAILED', 'Impossible de lire le média sélectionné.', response.status);
      }
      blob = await response.blob();
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      if (signal?.aborted) throw error;
      if (error instanceof TypeError) {
        throw new ApiClientError('STORY_MEDIA_READ_FAILED', 'Impossible de lire le média sélectionné.');
      }
      console.error('Impossible de lire le média sélectionné.', error);
      throw new ApiClientError('STORY_MEDIA_READ_FAILED', 'Impossible de lire le média sélectionné.');
    }
  }
  if (blob.size === 0) throw new ApiClientError('STORY_MEDIA_READ_FAILED', 'Le média sélectionné est vide.');
  if (blob.size > maxBytes) throw new ApiClientError('STORY_MEDIA_TOO_LARGE', 'Le média dépasse la limite autorisée.');
  actionRequestNumber = beginActionRequest(diagnosticAction, 'PUT', path);
  return new Promise((resolve, reject) => {
    const xhr = trackClientUpload(new XMLHttpRequest());
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      xhr.abort();
      reject(new DOMException('Upload aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    xhr.open('PUT', uploadUrl);
    configureWebUploadRequest(xhr, uploadUrl);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onerror = () => {
      cleanup();
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'request-failed', {
          requestNumber: actionRequestNumber,
          durationMs: Date.now() - startedAt,
          errorName: 'NetworkError',
        });
      }
      logUploadDiagnostic({
        path,
        durationMs: Date.now() - startedAt,
        error: new Error('Upload network error'),
      });
      reject(new ApiClientError(
        'STORY_MEDIA_UPLOAD_FAILED',
        'Impossible d’envoyer le média. Vérifie ta connexion.',
      ));
    };
    xhr.onload = () => {
      cleanup();
      const requestId = xhr.getResponseHeader('X-Request-ID') ?? undefined;
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'http-response', {
          requestNumber: actionRequestNumber,
          status: xhr.status,
          requestId,
          durationMs: Date.now() - startedAt,
        });
        logClientAction(diagnosticAction, 'response-read', {
          requestNumber: actionRequestNumber,
          status: xhr.status,
          requestId,
          durationMs: Date.now() - startedAt,
        });
      }
      logUploadDiagnostic({
        path,
        status: xhr.status,
        requestId,
        durationMs: Date.now() - startedAt,
        body: xhr.responseText,
      });
      resolve({ status: xhr.status, body: xhr.responseText, requestId });
    };
    xhr.send(blob);
  });
}

export const authApi = {
  async register(input: {
    username: string;
    email: string;
    password: string;
    language?: LanguageCode;
    termsVersion: string;
    termsAcceptedAt: string;
  }) {
    const result = await request(
      '/auth/register',
      sessionSchema,
      {
        method: 'POST',
        body: {
          ...input,
          username: input.username.trim().toLowerCase(),
          email: input.email.trim().toLowerCase(),
        },
      },
    );
    return normalizeAuthSession(result);
  },

  async checkUsernameAvailability(username: string): Promise<boolean> {
    const result = await request(
      `/auth/username-available?username=${encodeURIComponent(username.trim().toLowerCase())}`,
      z.object({
        data: z.object({
          username: z.string(),
          available: z.boolean(),
        }),
      }),
    );
    return result.available;
  },

  async login(input: { username: string; password: string }) {
    const result = await request('/auth/login', sessionSchema, {
      method: 'POST',
      body: {
        ...input,
        username: input.username.trim().toLowerCase(),
      },
    });
    return normalizeAuthSession(result);
  },

  async restoreWebSession() {
    const result = await request('/auth/session', webSessionSchema);
    useAuthStore.getState().setCsrfToken(result.csrfToken);
    return result;
  },

  logout(accessToken?: string) {
    return request(
      '/auth/logout',
      z.object({ data: z.object({ loggedOut: z.literal(true) }) }),
      { method: 'POST', accessToken },
    );
  },

  getCurrentUser(accessToken: string) {
    return request('/api/auth/me', userResponseSchema, { accessToken });
  },

  async changePassword(
    input: { currentPassword: string; newPassword: string },
    accessToken: string,
  ) {
    return request(
      '/api/auth/change-password',
      z.object({ data: z.object({ changed: z.literal(true) }) }),
      { method: 'POST', body: input, accessToken },
    );
  },

  verifyEmail(code: string, accessToken: string) {
    return request(
      '/auth/verify-email',
      z.object({ data: z.object({ verified: z.literal(true) }) }),
      { method: 'POST', body: { code }, accessToken },
    );
  },

  resendVerification(accessToken: string) {
    return request(
      '/auth/resend-verification',
      z.object({ data: z.object({ sent: z.literal(true) }) }),
      { method: 'POST', accessToken },
    );
  },

  forgotPassword(identifier: string) {
    return request(
      '/auth/forgot-password',
      z.object({ data: z.object({ accepted: z.literal(true) }) }),
      { method: 'POST', body: { identifier: identifier.trim().toLowerCase() } },
    );
  },

  verifyResetCode(identifier: string, code: string) {
    return request(
      '/auth/verify-reset-code',
      z.object({ data: z.object({ resetToken: z.string().regex(/^[a-f\d]{64}$/i) }) }),
      { method: 'POST', body: { identifier: identifier.trim().toLowerCase(), code } },
    );
  },

  resetPassword(resetToken: string, newPassword: string) {
    return request(
      '/auth/reset-password',
      z.object({ data: z.object({ reset: z.literal(true) }) }),
      {
        method: 'POST',
        body: { resetToken, newPassword },
      },
    );
  },
};

export const profileApi = {
  async get(accessToken: string) {
    return (await request('/api/me', profileResponseSchema, { accessToken })).user;
  },

  async update(
    input: { displayName?: string; about?: string; language?: LanguageCode },
    accessToken: string,
    diagnosticAction?: ClientActionDiagnostic,
  ) {
    try {
      return (await request('/api/me', profileResponseSchema, {
        method: 'PATCH',
        body: input,
        accessToken,
        diagnosticAction,
      })).user;
    } catch (error) {
      if (!mayHaveCommitted(error)) throw error;
      try {
        const current = await this.get(accessToken);
        const matches = (input.displayName === undefined
          || current.displayName === input.displayName.trim())
          && (input.about === undefined
            || current.about === (input.about.trim() || null))
          && (input.language === undefined || current.language === input.language);
        if (matches) return current;
      } catch (confirmationError) {
        console.warn('Impossible de confirmer la mise à jour du profil après une réponse ambiguë.', confirmationError);
      }
      throw error;
    }
  },

  requestEmailUpdate(
    input: { email: string; currentPassword?: string },
    accessToken: string,
  ) {
    return request(
      '/api/me/email',
      z.object({
        data: z.object({ sent: z.literal(true), emailMasked: z.string().nullable() }),
      }),
      {
        method: 'POST',
        body: { ...input, email: input.email.trim().toLowerCase() },
        accessToken,
      },
    );
  },

  verifyEmail(code: string, accessToken: string) {
    return request(
      '/api/me/email/verify',
      z.object({
        data: z.object({ emailMasked: z.string(), emailVerified: z.literal(true) }),
      }),
      { method: 'POST', body: { code }, accessToken },
    );
  },

  async uploadAvatar(
    uri: string,
    mimeType: string,
    accessToken: string,
    diagnosticAction?: ClientActionDiagnostic,
  ) {
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(uri);
    if (nativeFile && !nativeFile.exists) {
      throw new ApiClientError('AVATAR_READ_FAILED', 'La photo sélectionnée est introuvable.');
    }
    if (nativeFile && nativeFile.size !== null && nativeFile.size > 5 * 1024 * 1024) {
      throw new ApiClientError('AVATAR_TOO_LARGE', 'La photo doit peser 5 Mo ou moins.');
    }
    const upload = await request(
      '/api/me/avatar-upload',
      z.object({
        data: z.object({
          uploadUrl: z.string().url(),
          method: z.literal('PUT'),
          contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
          expiresAt: z.string().min(1),
        }),
      }),
      {
        method: 'POST',
        body: { contentType: mimeType },
        accessToken,
        diagnosticAction,
      },
    );

    let responseStatus: number | undefined;
    let responseRequestId: string | undefined;
    let payload: unknown;
    const uploadPath = new URL(upload.uploadUrl).pathname;
    const uploadStartedAt = Date.now();
    let actionRequestNumber: number | undefined;
    if (nativeFile) {
      actionRequestNumber = beginActionRequest(diagnosticAction, upload.method, uploadPath);
      try {
        const result = await nativeFile.upload(upload.uploadUrl, {
          httpMethod: upload.method,
          uploadType: UploadType.BINARY_CONTENT,
          mimeType: upload.contentType,
          headers: { 'Content-Type': upload.contentType },
        });
        responseRequestId = result.headers['x-request-id'] ?? result.headers['X-Request-ID'];
        responseStatus = result.status;
        logUploadDiagnostic({
          path: uploadPath,
          status: responseStatus,
          requestId: responseRequestId,
          durationMs: Date.now() - uploadStartedAt,
          body: result.body,
        });
        if (diagnosticAction) {
          logClientAction(diagnosticAction, 'http-response', {
            requestNumber: actionRequestNumber,
            status: responseStatus,
            requestId: responseRequestId,
            durationMs: Date.now() - uploadStartedAt,
          });
          logClientAction(diagnosticAction, 'response-read', {
            requestNumber: actionRequestNumber,
            status: responseStatus,
            requestId: responseRequestId,
            durationMs: Date.now() - uploadStartedAt,
          });
        }
        try {
          payload = JSON.parse(result.body);
        } catch (error) {
          if (error instanceof SyntaxError) {
            if (diagnosticAction) {
              logClientAction(diagnosticAction, 'response-read-failed', {
                requestNumber: actionRequestNumber,
                status: responseStatus,
                durationMs: Date.now() - uploadStartedAt,
                errorName: error.name,
              });
            }
            throw new ApiClientError('INVALID_RESPONSE', 'La réponse de l’envoi de photo est illisible.', responseStatus);
          }
          throw error;
        }
      } catch (error) {
        if (diagnosticAction) {
          logClientAction(diagnosticAction, 'request-failed', {
            requestNumber: actionRequestNumber,
            status: responseStatus,
            requestId: responseRequestId,
            durationMs: Date.now() - uploadStartedAt,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        }
        logUploadDiagnostic({
          path: uploadPath,
          durationMs: Date.now() - uploadStartedAt,
          error,
        });
        if (error instanceof ApiClientError) throw error;
        console.error('Impossible d’envoyer la photo sélectionnée.', error);
        throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’envoyer la photo. Vérifie ta connexion.');
      }
    } else {
      let blob: Blob;
      try {
        const imageResponse = await fetchSessionResource(uri);
        if (!imageResponse.ok) {
          throw new ApiClientError('AVATAR_READ_FAILED', 'Impossible de lire la photo sélectionnée.', imageResponse.status);
        }
        blob = await imageResponse.blob();
      } catch (error) {
        if (error instanceof ApiClientError) throw error;
        if (error instanceof TypeError) {
          throw new ApiClientError('AVATAR_READ_FAILED', 'Impossible de lire la photo sélectionnée.');
        }
        console.error('Impossible de lire la photo sélectionnée.', error);
        throw new ApiClientError('AVATAR_READ_FAILED', 'Impossible de lire la photo sélectionnée.');
      }
      actionRequestNumber = beginActionRequest(diagnosticAction, upload.method, uploadPath);
      let response: Response;
      try {
        response = await fetchSessionResource(upload.uploadUrl, {
          method: upload.method,
          headers: {
            'Content-Type': upload.contentType,
            ...(isApiUploadUrl(upload.uploadUrl) && useAuthStore.getState().csrfToken
              ? { 'X-CSRF-Token': useAuthStore.getState().csrfToken! }
              : {}),
          },
          credentials: isApiUploadUrl(upload.uploadUrl) ? 'include' : 'omit',
          body: blob,
        });
      } catch (error) {
        if (diagnosticAction) {
          logClientAction(diagnosticAction, 'request-failed', {
            requestNumber: actionRequestNumber,
            durationMs: Date.now() - uploadStartedAt,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        }
        logUploadDiagnostic({
          path: uploadPath,
          durationMs: Date.now() - uploadStartedAt,
          error,
        });
        if (error instanceof TypeError) {
          throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’envoyer la photo. Vérifie ta connexion.');
        }
        throw error;
      }
      responseStatus = response.status;
      responseRequestId = response.headers.get('X-Request-ID') ?? response.headers.get('cf-ray') ?? undefined;
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'http-response', {
          requestNumber: actionRequestNumber,
          status: responseStatus,
          requestId: responseRequestId,
          durationMs: Date.now() - uploadStartedAt,
        });
      }
      try {
        payload = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) {
          if (diagnosticAction) {
            logClientAction(diagnosticAction, 'response-read-failed', {
              requestNumber: actionRequestNumber,
              status: responseStatus,
              requestId: responseRequestId,
              durationMs: Date.now() - uploadStartedAt,
              errorName: error.name,
            });
          }
          logUploadDiagnostic({
            path: uploadPath,
            status: responseStatus,
            requestId: responseRequestId,
            durationMs: Date.now() - uploadStartedAt,
            error,
          });
          throw new ApiClientError('INVALID_RESPONSE', 'La réponse de l’envoi de photo est illisible.', responseStatus);
        }
        if (diagnosticAction) {
          logClientAction(diagnosticAction, 'response-read', {
            requestNumber: actionRequestNumber,
            status: responseStatus,
            requestId: responseRequestId,
            durationMs: Date.now() - uploadStartedAt,
          });
        }
        throw error;
      }
      logUploadDiagnostic({
        path: uploadPath,
        status: responseStatus,
        requestId: responseRequestId,
        durationMs: Date.now() - uploadStartedAt,
        body: JSON.stringify(payload),
      });
    }
    if (responseStatus === undefined) {
      throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’envoyer la photo.');
    }
    if (responseStatus < 200 || responseStatus >= 300) {
      const failure = errorResponseSchema.safeParse(payload);
      if (failure.success) {
        throw new ApiClientError(
          failure.data.error.code,
          failure.data.error.message,
          responseStatus,
          responseRequestId ?? failure.data.request_id,
        );
      }
      throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’enregistrer la photo du profil.', responseStatus, responseRequestId);
    }
    const result = z.object({ data: z.object({ avatarUrl: z.string().url() }) }).safeParse(payload);
    if (!result.success) {
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'response-validation-failed', {
          requestNumber: actionRequestNumber,
          status: responseStatus,
          requestId: responseRequestId,
        });
      }
      throw new ApiClientError('INVALID_RESPONSE', 'Le serveur a renvoyé une adresse de photo invalide.', responseStatus, responseRequestId);
    }
    if (diagnosticAction) {
      logClientAction(diagnosticAction, 'response-validation-finished', {
        requestNumber: actionRequestNumber,
        status: responseStatus,
        requestId: responseRequestId,
      });
    }
    return result.data.data.avatarUrl;
  },

  async deleteAccount(password: string, accessToken: string) {
    return request(
      '/api/me',
      z.object({ data: z.object({ deleted: z.literal(true) }) }),
      { method: 'DELETE', body: { password }, accessToken },
    );
  },
};

export const usersApi = {
  async search(query: string, accessToken: string): Promise<SearchUser[]> {
    const params = new URLSearchParams({ q: query.trim(), limit: '20' });
    return (await request(`/api/users/search?${params.toString()}`, userSearchResponseSchema, {
      accessToken,
    })).users;
  },
  async getByUsername(username: string, accessToken: string): Promise<SearchUser> {
    return (await request(
      `/api/users/username/${encodeURIComponent(username)}`,
      userByUsernameResponseSchema,
      { accessToken },
    )).user;
  },
};

export const adminApi = {
  async listReports(accessToken: string) {
    return (await request('/api/admin/reports', adminReportsResponseSchema, { accessToken })).reports;
  },

  async getReport(reportId: string, accessToken: string) {
    return (await request(
      `/api/admin/reports/${encodeURIComponent(reportId)}`,
      adminReportDetailResponseSchema,
      { accessToken },
    )).report;
  },

  async updateReportStatus(reportId: string, status: AdminReport['status'], accessToken: string) {
    return request(`/api/admin/reports/${encodeURIComponent(reportId)}`, z.object({
      data: z.object({ reportId: z.string(), status: z.enum(['new', 'in_progress', 'treated']) }),
    }), { method: 'PATCH', body: { status }, accessToken });
  },

  async searchUsers(query: string, accessToken: string) {
    const params = new URLSearchParams({ q: query.trim() });
    return (await request(`/api/admin/users?${params}`, adminUsersResponseSchema, { accessToken })).users;
  },

  async setVerified(userId: string, verified: boolean, accessToken: string) {
    const path = `/api/admin/verify/${encodeURIComponent(userId)}`;
    return verified
      ? request(path, z.object({ data: z.object({ userId: z.string(), isVerified: z.literal(true) }) }), {
          method: 'POST',
          body: {},
          accessToken,
        })
      : request(path, z.object({ data: z.object({ userId: z.string(), isVerified: z.literal(false) }) }), {
          method: 'DELETE',
          accessToken,
        });
  },

  async deactivateUser(userId: string, username: string, reason: string, accessToken: string) {
    return request(`/api/admin/users/${encodeURIComponent(userId)}`, z.object({
      data: z.object({ userId: z.string(), deactivated: z.literal(true), purgeAfterDays: z.number() }),
    }), { method: 'DELETE', body: { username, reason }, accessToken });
  },

  async restoreUser(userId: string, accessToken: string) {
    return request(`/api/admin/users/${encodeURIComponent(userId)}/restore`, z.object({
      data: z.object({ userId: z.string(), restored: z.literal(true) }),
    }), { method: 'POST', body: {}, accessToken });
  },

  async getAllStories(accessToken: string) {
    return (await request('/api/admin/stories', adminStoriesResponseSchema, { accessToken })).stories;
  },

  async searchGroups(query: string, accessToken: string) {
    const params = new URLSearchParams({ q: query.trim() });
    return (await request(`/api/admin/groups?${params}`, adminGroupsResponseSchema, { accessToken })).groups;
  },

  async deleteStory(storyId: string, accessToken: string) {
    return request(`/api/admin/stories/${encodeURIComponent(storyId)}`, z.object({
      data: z.object({ storyId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', accessToken });
  },

  async deleteGroup(groupId: string, title: string, reason: string, accessToken: string) {
    return request(`/api/admin/groups/${encodeURIComponent(groupId)}`, z.object({
      data: z.object({ groupId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', body: { title, reason }, accessToken });
  },

  async sendDirect(userId: string, text: string, accessToken: string) {
    return request(`/api/admin/direct/${encodeURIComponent(userId)}`, z.object({
      data: z.object({ conversationId: z.string(), messageId: z.string() }),
    }), { method: 'POST', body: { text }, accessToken });
  },

  async previewAnnouncement(accessToken: string) {
    return request('/api/admin/announcements/preview', z.object({
      data: z.object({ recipientCount: z.number().int().nonnegative() }),
    }), { accessToken });
  },

  async sendAnnouncement(text: string, accessToken: string) {
    return request('/api/admin/announcements', z.object({
      data: z.object({ sent: z.number().int().nonnegative() }),
    }), { method: 'POST', body: { text, confirmation: 'ENVOYER À TOUS' }, accessToken });
  },
};

export const blocksApi = {
  async listPage(accessToken: string, cursor?: string): Promise<{
    blocks: BlockedContact[];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    return request(`/api/blocks?${params.toString()}`, blocksPageSchema, { accessToken });
  },

  async listAll(accessToken: string): Promise<BlockedContact[]> {
    const blocks: BlockedContact[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.listPage(accessToken, cursor);
      blocks.push(...page.blocks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return blocks;
  },

  async block(userId: string, accessToken: string): Promise<void> {
    await request('/api/blocks', z.object({
      data: z.object({ userId: z.string(), blocked: z.literal(true) }),
    }), { method: 'POST', body: { userId }, accessToken });
  },

  async unblock(userId: string, accessToken: string): Promise<void> {
    await request(`/api/blocks/${encodeURIComponent(userId)}`, z.object({
      data: z.object({ userId: z.string(), unblocked: z.literal(true) }),
    }), { method: 'DELETE', accessToken });
  },
};

async function uploadPostFile(
  uri: string,
  blob: Blob | undefined,
  url: string,
  mimeType: string,
  accessToken: string,
  onProgress: (progress: number) => void,
): Promise<void> {
  if (Platform.OS !== 'web') {
    const file = new ExpoFile(uri);
    if (!file.exists) throw new ApiClientError('POST_MEDIA_READ_FAILED', 'Le média sélectionné est introuvable.');
    const result = await file.upload(url, {
      httpMethod: 'PUT',
      uploadType: UploadType.BINARY_CONTENT,
      mimeType,
      headers: { 'Content-Type': mimeType, Authorization: `Bearer ${accessToken}` },
      onProgress: ({ bytesSent, totalBytes }) => {
        if (totalBytes > 0) onProgress(Math.min(100, Math.round(bytesSent / totalBytes * 100)));
      },
    });
    if (result.status < 200 || result.status >= 300) {
      let payload: unknown;
      try {
        payload = JSON.parse(result.body) as unknown;
      } catch {
        payload = undefined;
      }
      const errorResponse = errorResponseSchema.safeParse(payload);
      const requestId = result.headers['x-request-id'] ?? result.headers['X-Request-ID'];
      if (errorResponse.success) {
        throw new ApiClientError(
          errorResponse.data.error.code,
          errorResponse.data.error.message,
          result.status,
          requestId ?? errorResponse.data.request_id,
        );
      }
      throw new ApiClientError(
        'POST_MEDIA_UPLOAD_FAILED',
        `L’envoi du média a échoué (HTTP ${result.status}).`,
        result.status,
        requestId,
      );
    }
    return;
  }

  const fileBlob = blob ?? await fetchSessionResource(uri).then(async (response) => {
    if (!response.ok) throw new ApiClientError('POST_MEDIA_READ_FAILED', 'Impossible de lire le média sélectionné.');
    return response.blob();
  });
  await new Promise<void>((resolve, reject) => {
    const xhr = trackClientUpload(new XMLHttpRequest());
    xhr.open('PUT', url);
    configureWebUploadRequest(xhr, url);
    xhr.setRequestHeader('Content-Type', mimeType);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
    };
    xhr.onerror = () => reject(new ApiClientError('NETWORK_ERROR', 'Impossible d’envoyer le média. Vérifie ta connexion.'));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(xhr.responseText) as unknown;
      } catch {
        payload = undefined;
      }
      const errorResponse = errorResponseSchema.safeParse(payload);
      const requestId = xhr.getResponseHeader('X-Request-ID') ?? undefined;
      if (errorResponse.success) {
        reject(new ApiClientError(
          errorResponse.data.error.code,
          errorResponse.data.error.message,
          xhr.status,
          requestId ?? errorResponse.data.request_id,
        ));
      } else {
        reject(new ApiClientError(
          'POST_MEDIA_UPLOAD_FAILED',
          `L’envoi du média a échoué (HTTP ${xhr.status}).`,
          xhr.status,
          requestId,
        ));
      }
    };
    xhr.send(fileBlob);
  });
}

export const postsApi = {
  async list(accessToken: string, cursor?: string, limit = 20) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set('cursor', cursor);
    return request(`/api/posts?${params}`, postsPageSchema, { accessToken });
  },

  async getById(postId: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}`, postOneSchema, { accessToken });
  },

  async uploadMedia(input: {
    type: 'image' | 'video'; mimeType: string; size: number; width: number; height: number;
    durationSeconds?: number; uri: string; blob?: Blob; thumbnailUri?: string; thumbnailBlob?: Blob;
  }, accessToken: string, onProgress: (progress: number) => void) {
    const ticket = await request('/api/posts/uploads', z.object({
      data: z.object({ mediaId: z.string().uuid(), uploadUrl: z.string().url(), thumbnailUrl: z.string().url().nullable() }),
    }), {
      method: 'POST',
      accessToken,
      body: {
        type: input.type,
        mimeType: input.mimeType,
        size: input.size,
        width: input.width,
        height: input.height,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
      },
    });
    await uploadPostFile(input.uri, input.blob, ticket.uploadUrl, input.mimeType, accessToken, (value) => {
      onProgress(input.type === 'video' ? Math.round(value * 0.9) : value);
    });
    if (ticket.thumbnailUrl) {
      if (!input.thumbnailUri) throw new ApiClientError('POST_THUMBNAIL_REQUIRED', 'La miniature vidéo est absente.');
      await uploadPostFile(input.thumbnailUri, input.thumbnailBlob, ticket.thumbnailUrl, 'image/jpeg', accessToken, (value) => {
        onProgress(90 + Math.round(value * 0.1));
      });
    }
    return ticket.mediaId;
  },

  async create(input: { body: string; caption: string; mediaId: string | null; idempotencyKey: string }, accessToken: string) {
    return request('/api/posts', postOneSchema, { method: 'POST', body: input, accessToken });
  },

  async share(postId: string, input: { comment: string; idempotencyKey: string }, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/share`, postOneSchema, {
      method: 'POST',
      body: input,
      accessToken,
    }).then((result) => result.post);
  },

  async like(postId: string, liked: boolean, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/like`, z.object({
      data: z.object({ liked: z.boolean(), likeCount: z.number().int().nonnegative() }),
    }), { method: liked ? 'POST' : 'DELETE', accessToken });
  },

  async likes(postId: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/likes`, postLikesSchema, { accessToken });
  },

  async comments(postId: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/comments`, postCommentsSchema, { accessToken });
  },

  async addComment(postId: string, body: string, idempotencyKey: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/comments`, z.object({
      data: z.object({ comment: postCommentSchema }),
    }), { method: 'POST', body: { body, idempotencyKey }, accessToken });
  },

  async deleteComment(postId: string, commentId: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}`, z.object({
      data: z.object({ commentId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', accessToken });
  },

  async delete(postId: string, accessToken: string, idempotencyKey: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}`, z.object({
      data: z.object({ postId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', body: { idempotencyKey }, accessToken });
  },

  async report(postId: string, reason: string, accessToken: string) {
    return request(`/api/posts/${encodeURIComponent(postId)}/report`, z.object({
      data: z.object({ reported: z.literal(true) }),
    }), {
      method: 'POST',
      body: {
        reason,
        platform: Platform.OS === 'android' || Platform.OS === 'ios' ? Platform.OS : 'web',
        appVersion: Constants.expoConfig?.version ?? '',
      },
      accessToken,
    });
  },
};

export const reportsApi = {
  async create(input: ReportSubmission, accessToken: string) {
    return request('/api/reports', reportCreateResponseSchema, {
      method: 'POST',
      body: input,
      accessToken,
    });
  },
};

export const conversationApi = {
  async createSocketTicket(
    accessToken: string,
    deviceId: string,
    conversationId?: string,
    signal?: AbortSignal,
  ): Promise<{ ticket: string; expiresAt: number }> {
    return request('/api/conversations/socket-ticket', z.object({
      data: z.object({
        ticket: z.string().regex(/^[0-9a-f]{64}$/),
        expiresAt: z.number().int().positive(),
        deviceId: z.string().uuid(),
      }),
    }), {
      method: 'POST',
      body: { deviceId, ...(conversationId ? { conversationId } : {}) },
      accessToken,
      signal,
    });
  },

  async list(accessToken: string): Promise<Conversation[]> {
    return (await this.listPage(accessToken, undefined, 100)).conversations;
  },

  async listPage(
    accessToken: string,
    cursor?: string,
    limit = 30,
    search = '',
    filter: 'main' | 'archived' | 'all' | 'groups' = 'main',
  ): Promise<ConversationPage> {
    const query = new URLSearchParams({
      limit: String(limit),
      filter: filter === 'groups' ? 'main' : filter,
    });
    if (filter === 'groups') query.set('type', 'groups');
    if (cursor) query.set('cursor', cursor);
    if (search.trim()) query.set('q', search.trim());
    return request(`/api/conversations?${query.toString()}`, z.object({
      data: z.object({
        conversations: z.array(conversationSchema),
        nextCursor: z.string().nullable().default(null),
      }),
    }), { accessToken });
  },

  async getArchivedPreference(accessToken: string): Promise<boolean> {
    const result = await request('/api/conversations/preferences', z.object({
      data: z.object({ keepArchived: z.boolean() }),
    }), { accessToken });
    return result.keepArchived;
  },

  async updateArchivedPreference(keepArchived: boolean, accessToken: string): Promise<boolean> {
    const result = await request('/api/conversations/preferences', z.object({
      data: z.object({ keepArchived: z.boolean() }),
    }), { method: 'PATCH', body: { keepArchived }, accessToken });
    return result.keepArchived;
  },

  async getConversation(conversationId: string, accessToken: string) {
    const result = await request(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      z.object({ data: z.object({ conversation: conversationSchema }) }),
      { accessToken },
    );
    return result.conversation;
  },

  async getDirectByUser(userId: string, accessToken: string): Promise<Conversation | null> {
    const result = await request(
      `/api/conversations/direct/by-user/${encodeURIComponent(userId)}`,
      z.object({ data: z.object({ conversation: conversationSchema.nullable() }) }),
      { accessToken },
    );
    return result.conversation;
  },

  async updateSettings(
    conversationId: string,
    action: 'pin' | 'unpin' | 'archive' | 'unarchive' | 'read' | 'unread' | 'mute' | 'unmute',
    accessToken: string,
  ) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/settings`, z.object({
      data: z.object({
        conversationId: z.string(),
        action: z.string(),
      }),
    }), { method: 'PATCH', body: { action }, accessToken });
  },

  async updateState(
    conversationId: string,
    state: ConversationStatePatch,
    accessToken: string,
  ) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/state`, z.object({
      data: z.object({
        conversationId: z.string(),
        state: z.object({
          archived: z.boolean(),
          pinned: z.boolean(),
          pinnedAt: z.string().nullable(),
          mutedUntil: z.number().int().nonnegative().nullable(),
          deletedAt: z.string().nullable(),
          clearedBeforeSeq: z.number().int().nonnegative(),
        }),
      }),
    }), { method: 'PATCH', body: state, accessToken });
  },

  async updateStateBulk(
    conversationIds: string[],
    state: ConversationStatePatch | { deleted: true },
    accessToken: string,
  ) {
    return request('/api/conversations/state/bulk', z.object({
      data: z.object({
        states: z.array(z.object({
          conversationId: z.string(),
          state: z.object({
            archived: z.boolean(),
            pinned: z.boolean(),
            pinnedAt: z.string().nullable(),
            mutedUntil: z.number().int().nonnegative().nullable(),
            deletedAt: z.string().nullable(),
            clearedBeforeSeq: z.number().int().nonnegative(),
          }),
        })),
      }),
    }), {
      method: 'POST',
      body: 'deleted' in state
        ? { conversationIds, deleted: true }
        : { conversationIds, state },
      accessToken,
    });
  },

  async updateGroupInfoPermission(
    conversationId: string,
    groupInfoPermission: 'admins' | 'members',
    accessToken: string,
  ) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/settings`, z.object({
      data: z.object({
        conversationId: z.string(),
        groupInfoPermission: z.enum(['admins', 'members']),
      }),
    }), {
      method: 'PATCH',
      body: { groupInfoPermission },
      accessToken,
    });
  },

  async getGroupAvatarEvents(conversationId: string, accessToken: string) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/avatar-events`, z.object({
      data: z.object({
        events: z.array(groupAvatarEventSchema),
        nextBeforeVersion: z.number().int().positive().nullable(),
      }),
    }), { accessToken });
  },

  async deleteGroupAvatar(conversationId: string, accessToken: string) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}`, groupAvatarUpdateResponseSchema, {
      method: 'PATCH',
      body: { avatarKey: null },
      accessToken,
    });
  },

  async setMute(conversationId: string, duration: '8h' | '1w' | 'always' | 'off', accessToken: string) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/mute`, z.object({
      data: z.object({
        conversationId: z.string(),
        duration: z.enum(['8h', '1w', 'always', 'off']),
      }),
    }), { method: 'PATCH', body: { duration }, accessToken });
  },

  async deleteConversation(conversationId: string, accessToken: string, clearedBeforeSeq?: number) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}`, z.object({
      data: z.object({
        conversationId: z.string(),
        deleted: z.literal(true),
        state: z.object({
          archived: z.boolean(),
          pinned: z.boolean(),
          pinnedAt: z.string().nullable(),
          mutedUntil: z.number().int().nonnegative().nullable(),
          deletedAt: z.string().nullable(),
          clearedBeforeSeq: z.number().int().nonnegative(),
        }),
      }),
    }), {
      method: 'DELETE',
      ...(clearedBeforeSeq === undefined ? {} : { body: { clearedBeforeSeq } }),
      accessToken,
    });
  },

  async clearConversation(conversationId: string, accessToken: string) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/clear`, z.object({
      data: z.object({
        conversationId: z.string(),
        cleared: z.literal(true),
        suppressedCount: z.number().int().nonnegative(),
      }),
    }), { method: 'POST', accessToken });
  },

  async startDirect(phoneNumber: string, accessToken: string): Promise<Conversation> {
    const result = await request('/api/conversations/direct', z.object({
      data: z.object({
        conversation: conversationSchema,
      }),
    }), {
      method: 'POST',
      body: { phoneNumber: normalizePhoneNumber(phoneNumber) },
      accessToken,
    });
    return result.conversation;
  },

  async createFromUser(input: { userId: string; reopen?: boolean }, accessToken: string): Promise<Conversation> {
    const result = await request('/api/conversations', z.object({
      data: z.object({ conversation: conversationSchema }),
    }), {
      method: 'POST',
      body: { type: 'direct', userId: input.userId, reopen: input.reopen ?? false },
      accessToken,
    });
    return result.conversation;
  },

  async createGroup(
    input: { title: string; description?: string; userIds: string[]; clientId: string },
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const result = await request('/api/conversations', z.object({
      data: z.object({
        conversation: conversationSchema,
      }),
    }), {
      method: 'POST',
      body: {
        type: 'group',
        title: input.title,
        description: input.description,
        userIds: input.userIds,
        client_id: input.clientId,
      },
      accessToken,
      signal,
    });
    return result.conversation;
  },

  async addParticipantById(conversationId: string, userId: string, accessToken: string) {
    const result = await request(`/api/conversations/${encodeURIComponent(conversationId)}/participants`, z.object({
      data: z.object({
        participant: groupParticipantSchema.omit({ joinedAt: true }),
      }),
    }), {
      method: 'POST',
      body: { userId },
      accessToken,
    });
    return result.participant;
  },

  async updateGroupProfile(
    conversationId: string,
    input: { title: string; description: string },
    accessToken: string,
  ) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/profile`,
      z.object({ data: z.object({ title: z.string(), description: z.string().nullable() }) }),
      { method: 'PATCH', body: input, accessToken },
    );
  },

  async uploadGroupAvatar(
    conversationId: string,
    uri: string,
    accessToken: string,
    signal?: AbortSignal,
    onProgress: (percent: number) => void = () => {},
  ) {
    const maxBytes = 5 * 1024 * 1024;
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(uri);
    let webBlob: Blob | undefined;
    let size = 0;
    if (nativeFile) {
      if (!nativeFile.exists || nativeFile.size === null || nativeFile.size === 0) {
        throw new ApiClientError('AVATAR_READ_FAILED', 'La photo préparée est introuvable ou vide.');
      }
      size = nativeFile.size;
    } else {
      let response: Response;
      try {
        response = await fetchSessionResource(uri, { signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiClientError('AVATAR_READ_FAILED', 'Impossible de lire la photo sélectionnée.');
      }
      if (!response.ok) {
        throw new ApiClientError('AVATAR_READ_FAILED', 'Impossible de lire la photo sélectionnée.', response.status);
      }
      webBlob = await response.blob();
      size = webBlob.size;
    }
    if (size > maxBytes) {
      throw new ApiClientError('AVATAR_TOO_LARGE', 'La photo du groupe ne doit pas dépasser 5 Mo.');
    }
    if (signal?.aborted) throw new DOMException('Upload aborted', 'AbortError');

    const path = `/api/conversations/${encodeURIComponent(conversationId)}`;
    const signedUpload = await request(path + '/avatar-upload', z.object({
      data: z.object({
        avatarKey: z.string().uuid(),
        uploadUrl: z.string().url(),
        method: z.literal('PUT'),
        contentType: z.literal('image/jpeg'),
        maxBytes: z.number().int().positive(),
        expiresAt: z.string(),
      }),
    }), {
      method: 'POST',
      body: { contentType: 'image/jpeg' },
      accessToken,
      signal,
    });
    if (size > signedUpload.maxBytes) {
      throw new ApiClientError('AVATAR_TOO_LARGE', 'La photo du groupe ne doit pas dépasser 5 Mo.');
    }

    if (nativeFile) {
      let result: { status: number };
      try {
        result = await nativeFile.upload(signedUpload.uploadUrl, {
          httpMethod: signedUpload.method,
          uploadType: UploadType.BINARY_CONTENT,
          mimeType: signedUpload.contentType,
          headers: { 'Content-Type': signedUpload.contentType },
          signal,
          onProgress: ({ bytesSent, totalBytes }) => {
            if (totalBytes > 0) onProgress(Math.min(90, Math.round(bytesSent / totalBytes * 90)));
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’envoyer la photo du groupe. Réessaie.');
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('AVATAR_UPLOAD_FAILED', 'Le serveur a refusé la photo du groupe.', result.status);
      }
    } else if (webBlob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const cleanup = () => signal?.removeEventListener('abort', abort);
        const abort = () => xhr.abort();
        xhr.open(signedUpload.method, signedUpload.uploadUrl);
        configureWebUploadRequest(xhr, signedUpload.uploadUrl);
        xhr.setRequestHeader('Content-Type', signedUpload.contentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.min(90, Math.round(event.loaded / event.total * 90)));
        };
        xhr.onload = () => {
          cleanup();
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('AVATAR_UPLOAD_FAILED', 'Le serveur a refusé la photo du groupe.', xhr.status));
        };
        xhr.onerror = () => {
          cleanup();
          reject(new ApiClientError('AVATAR_UPLOAD_FAILED', 'Impossible d’envoyer la photo du groupe. Réessaie.'));
        };
        xhr.onabort = () => {
          cleanup();
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(webBlob);
      });
    }
    onProgress(92);

    const updated = await request(path, groupAvatarUpdateResponseSchema, {
      method: 'PATCH',
      body: { avatarKey: signedUpload.avatarKey },
      accessToken,
      signal,
    });
    onProgress(100);
    return updated;
  },

  getParticipants(conversationId: string, accessToken: string) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/participants`,
      groupParticipantsResponseSchema,
      { accessToken },
    );
  },

  async addParticipant(conversationId: string, phoneNumber: string, accessToken: string) {
    const result = await request(`/api/conversations/${encodeURIComponent(conversationId)}/participants`, z.object({
      data: z.object({
        participant: groupParticipantSchema.omit({ joinedAt: true }),
      }),
    }), {
      method: 'POST',
      body: { phoneNumber: normalizePhoneNumber(phoneNumber) },
      accessToken,
    });
    return result.participant;
  },

  async updateParticipantRole(
    conversationId: string,
    participantId: string,
    role: GroupParticipant['role'],
    accessToken: string,
  ) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/participants/${encodeURIComponent(participantId)}/role`,
      z.object({
        data: z.object({
          participantId: z.string(),
          role: z.enum(['member', 'admin']),
        }),
      }),
      {
        method: 'PATCH',
        body: { role },
        accessToken,
      },
    );
  },

  async removeParticipant(conversationId: string, participantId: string, accessToken: string) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/participants/${encodeURIComponent(participantId)}`,
      z.object({
        data: z.object({
          participantId: z.string(),
          removed: z.literal(true),
        }),
      }),
      {
        method: 'DELETE',
        accessToken,
      },
    );
  },

  async getMessages(conversationId: string, accessToken: string) {
    return request(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, z.object({
      data: z.object({
        messages: z.array(messageSchema),
        nextBefore: z.string().nullable(),
      }),
    }), { accessToken });
  },

  async getMessagePage(conversationId: string, accessToken: string, before?: string) {
    const query = new URLSearchParams({ limit: '40' });
    if (before) query.set('before', before);
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages?${query.toString()}`,
      z.object({
        data: z.object({
          messages: z.array(messageSchema),
          nextBefore: z.string().nullable(),
        }),
      }),
      { accessToken },
    );
  },

  async deleteMessages(
    conversationId: string,
    messageIds: string[],
    scope: 'me' | 'all',
    accessToken: string,
  ) {
    const responseSchema = z.object({
      data: z.object({
        messageIds: z.array(z.string()),
        scope: z.enum(['me', 'all']),
        deleted: z.literal(true),
        refused: z.array(z.object({
          id: z.string(),
          reason: z.enum([
            'MESSAGE_NOT_FOUND',
            'MESSAGE_DELETE_FORBIDDEN',
            'DELETE_WINDOW_EXPIRED',
            'STATE_CHANGED',
            'BULK_ABORTED',
          ]),
        })),
      }),
    });
    if (messageIds.length === 1) {
      const query = new URLSearchParams({ scope, conversationId });
      return request(
        `/api/messages/${encodeURIComponent(messageIds[0])}?${query.toString()}`,
        responseSchema,
        { method: 'DELETE', accessToken },
      );
    }
    return request(
      '/api/messages/bulk-delete',
      responseSchema,
      { method: 'POST',       body: { ids: messageIds, scope }, accessToken },
    );
  },

  async sendMessage(
    conversationId: string,
    input: {
      clientMessageId: string;
      text: string;
      type?: 'text' | 'audio' | 'image' | 'video' | 'document' | 'album';
      mediaIds?: string[];
      replyToId?: string;
      storyId?: string;
      sharedPostId?: string;
    },
    accessToken: string,
    signal?: AbortSignal,
  ) {
    const result = await request(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      z.object({ data: z.object({ message: messageSchema }) }),
      {
        method: 'POST',
        body: input,
        accessToken,
        signal,
      },
    );
    return result.message;
  },

  async uploadAudio(
    conversationId: string,
    audio: { uri: string; blob?: Blob; durationSeconds: number; waveform: number[] },
    accessToken: string,
    signal?: AbortSignal,
    onProgress: (percent: number) => void = () => {},
  ): Promise<string> {
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(audio.uri);
    let webBlob: Blob | undefined;
    let size: number;
    let mimeType: 'audio/mp4' | 'audio/webm';
    let fileName: 'voice.m4a' | 'voice.webm';
    if (nativeFile) {
      if (!nativeFile.exists || nativeFile.size === null) {
        throw new ApiClientError('AUDIO_READ_FAILED', 'L’enregistrement vocal est introuvable.');
      }
      size = nativeFile.size;
      mimeType = 'audio/mp4';
      fileName = 'voice.m4a';
    } else {
      if (audio.blob) {
        webBlob = audio.blob;
      } else {
        let response: Response;
        try {
          response = await fetchSessionResource(audio.uri, { signal });
        } catch (error) {
          if (error instanceof TypeError) {
            throw new ApiClientError('AUDIO_READ_FAILED', 'Impossible de lire l’enregistrement vocal du navigateur.');
          }
          throw error;
        }
        if (!response.ok) throw new ApiClientError('AUDIO_READ_FAILED', 'Impossible de lire l’enregistrement vocal du navigateur.');
        webBlob = await response.blob();
      }
      size = webBlob.size;
      mimeType = 'audio/webm';
      fileName = 'voice.webm';
    }
    if (size <= 0 || size > 10 * 1024 * 1024) {
      throw new ApiClientError('AUDIO_TOO_LARGE', 'Le vocal doit peser 10 Mo ou moins.');
    }
    const signedUpload = await request(
      '/api/uploads/sign',
      z.object({
        data: z.object({
          mediaId: z.string().uuid(),
          uploadUrl: z.string().url(),
          method: z.literal('PUT'),
          contentType: z.enum(['audio/mp4', 'audio/webm']),
          size: z.number().int().positive(),
        }),
      }),
      {
        method: 'POST',
        body: {
          conversationId,
          type: 'audio',
          mimeType,
          fileName,
          size,
          durationSeconds: Math.max(1, Math.round(audio.durationSeconds)),
          waveform: audio.waveform,
          caption: '',
        },
        accessToken,
        signal,
      },
    );
    if (nativeFile) {
      let result: { status: number };
      try {
        result = await nativeFile.upload(signedUpload.uploadUrl, {
          httpMethod: signedUpload.method,
          uploadType: UploadType.BINARY_CONTENT,
          mimeType: signedUpload.contentType,
          headers: { 'Content-Type': signedUpload.contentType },
          onProgress: ({ bytesSent, totalBytes }) => {
            if (totalBytes > 0) onProgress(Math.min(100, Math.round(bytesSent / totalBytes * 100)));
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiClientError('AUDIO_UPLOAD_FAILED', 'Impossible d’envoyer le vocal. Il reste en attente pour réessayer.');
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('AUDIO_UPLOAD_FAILED', 'Le serveur a refusé l’envoi du vocal.', result.status);
      }
    } else if (webBlob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const abort = () => xhr.abort();
        xhr.open(signedUpload.method, signedUpload.uploadUrl);
        configureWebUploadRequest(xhr, signedUpload.uploadUrl);
        xhr.setRequestHeader('Content-Type', signedUpload.contentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
        };

        xhr.onload = () => {
          signal?.removeEventListener('abort', abort);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('AUDIO_UPLOAD_FAILED', 'Le serveur a refusé l’envoi du vocal.', xhr.status));
        };
        xhr.onerror = () => {
          signal?.removeEventListener('abort', abort);
          reject(new ApiClientError('AUDIO_UPLOAD_FAILED', 'Impossible d’envoyer le vocal. Il reste en attente pour réessayer.'));
        };
        xhr.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(webBlob);
      });
    }
    onProgress(100);
    return signedUpload.mediaId;
  },

  async uploadImage(
    conversationId: string,
    image: {
      uri: string;
      blob?: Blob;
      mimeType: 'image/jpeg';
      fileName: string;
      size: number;
      width: number;
      height: number;
      caption: string;
    },
    accessToken: string,
    signal?: AbortSignal,
    onProgress: (percent: number) => void = () => {},
  ): Promise<string> {
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(image.uri);
    let blob = image.blob;
    let size = image.size;
    if (nativeFile) {
      if (!nativeFile.exists || nativeFile.size === null || nativeFile.size === 0) {
        throw new ApiClientError('IMAGE_READ_FAILED', 'La photo en attente est introuvable.');
      }
      size = nativeFile.size;
    } else if (!blob) {
      const response = await fetchSessionResource(image.uri, { signal });
      if (!response.ok) throw new ApiClientError('IMAGE_READ_FAILED', 'Impossible de lire la photo sélectionnée.', response.status);
      blob = await response.blob();
      size = blob.size;
    } else {
      size = blob.size;
    }
    if (size <= 0 || size > 16 * 1024 * 1024) {
      throw new ApiClientError('IMAGE_TOO_LARGE', 'Chaque photo doit peser 16 Mo ou moins.');
    }
    const upload = await request(
      '/api/uploads/sign',
      z.object({
        data: z.object({
          mediaId: z.string().uuid(),
          uploadUrl: z.string().url(),
          method: z.literal('PUT'),
          contentType: z.literal('image/jpeg'),
          size: z.number().int().positive(),
        }),
      }),
      {
        method: 'POST',
        body: {
          conversationId,
          type: 'image',
          mimeType: image.mimeType,
          fileName: image.fileName,
          size,
          width: image.width,
          height: image.height,
          caption: image.caption,
        },
        accessToken,
        signal,
      },
    );
    if (nativeFile) {
      const result = await nativeFile.upload(upload.uploadUrl, {
        httpMethod: upload.method,
        uploadType: UploadType.BINARY_CONTENT,
        mimeType: upload.contentType,
        headers: { 'Content-Type': upload.contentType },
        signal,
        onProgress: ({ bytesSent, totalBytes }) => {
          if (totalBytes > 0) onProgress(Math.min(100, Math.round(bytesSent / totalBytes * 100)));
        },
      });
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('IMAGE_UPLOAD_FAILED', 'Le serveur a refusé l’envoi de la photo.', result.status);
      }
    } else if (blob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const abort = () => xhr.abort();
        xhr.open(upload.method, upload.uploadUrl);
        configureWebUploadRequest(xhr, upload.uploadUrl);
        xhr.setRequestHeader('Content-Type', upload.contentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
        };
        xhr.onload = () => {
          signal?.removeEventListener('abort', abort);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('IMAGE_UPLOAD_FAILED', 'Le serveur a refusé l’envoi de la photo.', xhr.status));
        };
        xhr.onerror = () => {
          signal?.removeEventListener('abort', abort);
          reject(new ApiClientError('IMAGE_UPLOAD_FAILED', 'Impossible d’envoyer la photo. Elle reste en attente.'));
        };
        xhr.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(blob);
      });
    }
    onProgress(100);
    return upload.mediaId;
  },

  async uploadVideo(
    conversationId: string,
    video: {
      uri: string;
      blob?: Blob;
      thumbnailUri: string;
      thumbnailBlob?: Blob;
      mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm';
      fileName: string;
      size: number;
      width: number;
      height: number;
      durationSeconds: number;
      caption: string;
    },
    accessToken: string,
    signal?: AbortSignal,
    onProgress: (percent: number) => void = () => {},
  ): Promise<string> {
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(video.uri);
    let blob = video.blob;
    let size = video.size;
    if (nativeFile) {
      if (!nativeFile.exists || nativeFile.size === null || nativeFile.size === 0) {
        throw new ApiClientError('VIDEO_READ_FAILED', 'La vidéo en attente est introuvable.');
      }
      size = nativeFile.size;
    } else if (!blob) {
      const response = await fetchSessionResource(video.uri, { signal });
      if (!response.ok) throw new ApiClientError('VIDEO_READ_FAILED', 'Impossible de lire la vidéo sélectionnée.', response.status);
      blob = await response.blob();
      size = blob.size;
    } else {
      size = blob.size;
    }
    if (size <= 0 || size > 64 * 1024 * 1024) {
      throw new ApiClientError('VIDEO_TOO_LARGE', 'La vidéo doit peser 64 Mo ou moins.');
    }
    if (video.durationSeconds < 1 || video.durationSeconds > 180) {
      throw new ApiClientError('VIDEO_TOO_LONG', 'La vidéo doit durer trois minutes ou moins.');
    }
    const upload = await request(
      '/api/uploads/sign',
      z.object({
        data: z.object({
          mediaId: z.string().uuid(),
          uploadUrl: z.string().url(),
          method: z.literal('PUT'),
          contentType: z.enum(['video/mp4', 'video/quicktime', 'video/webm']),
          size: z.number().int().positive(),
          thumbnailUploadUrl: z.string().url(),
          thumbnailContentType: z.literal('image/jpeg'),
        }),
      }),
      {
        method: 'POST',
        body: {
          conversationId,
          type: 'video',
          mimeType: video.mimeType,
          fileName: video.fileName,
          size,
          width: video.width,
          height: video.height,
          durationSeconds: video.durationSeconds,
          caption: video.caption,
        },
        accessToken,
        signal,
      },
    );
    if (nativeFile) {
      let result: { status: number };
      try {
        result = await nativeFile.upload(upload.uploadUrl, {
          httpMethod: upload.method,
          uploadType: UploadType.BINARY_CONTENT,
          mimeType: upload.contentType,
          headers: { 'Content-Type': upload.contentType },
          signal,
          onProgress: ({ bytesSent, totalBytes }) => {
            if (totalBytes > 0) onProgress(Math.min(90, Math.round(bytesSent / totalBytes * 90)));
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiClientError('VIDEO_UPLOAD_FAILED', 'Impossible d’envoyer la vidéo. Elle reste en attente pour réessayer.');
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('VIDEO_UPLOAD_FAILED', 'Le serveur a refusé l’envoi de la vidéo.', result.status);
      }
    } else if (blob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const abort = () => xhr.abort();
        xhr.open(upload.method, upload.uploadUrl);
        configureWebUploadRequest(xhr, upload.uploadUrl);
        xhr.setRequestHeader('Content-Type', upload.contentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.min(90, Math.round(event.loaded / event.total * 90)));
        };
        xhr.onload = () => {
          signal?.removeEventListener('abort', abort);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('VIDEO_UPLOAD_FAILED', 'Le serveur a refusé l’envoi de la vidéo.', xhr.status));
        };
        xhr.onerror = () => {
          signal?.removeEventListener('abort', abort);
          reject(new ApiClientError('VIDEO_UPLOAD_FAILED', 'Impossible d’envoyer la vidéo. Elle reste en attente.'));
        };
        xhr.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(blob);
      });
    }
    onProgress(90);
    let thumbnailBlob = video.thumbnailBlob;
    const thumbnailFile = Platform.OS === 'web' ? null : new ExpoFile(video.thumbnailUri);
    let thumbnailSize: number;
    if (thumbnailFile) {
      if (!thumbnailFile.exists || thumbnailFile.size === null || thumbnailFile.size <= 0 || thumbnailFile.size > 2 * 1024 * 1024) {
        throw new ApiClientError('VIDEO_THUMBNAIL_INVALID', 'La miniature vidéo doit peser 2 Mo ou moins.');
      }
      thumbnailSize = thumbnailFile.size;
    } else {
      if (!thumbnailBlob) {
        const         response = await fetchSessionResource(video.thumbnailUri, { signal });
        if (!response.ok) throw new ApiClientError('VIDEO_THUMBNAIL_READ_FAILED', 'Impossible de lire la miniature vidéo.');
        thumbnailBlob = await response.blob();
      }
      thumbnailSize = thumbnailBlob.size;
      if (thumbnailSize <= 0 || thumbnailSize > 2 * 1024 * 1024) {
        throw new ApiClientError('VIDEO_THUMBNAIL_INVALID', 'La miniature vidéo doit peser 2 Mo ou moins.');
      }
    }
    if (thumbnailFile) {
      const result = await thumbnailFile.upload(upload.thumbnailUploadUrl, {
        httpMethod: 'PUT',
        uploadType: UploadType.BINARY_CONTENT,
        mimeType: upload.thumbnailContentType,
        headers: { 'Content-Type': upload.thumbnailContentType },
        signal,
        onProgress: ({ bytesSent, totalBytes }) => {
          if (totalBytes > 0) onProgress(90 + Math.min(10, Math.round(bytesSent / totalBytes * 10)));
        },
      });
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('VIDEO_THUMBNAIL_UPLOAD_FAILED', 'Impossible d’envoyer la miniature de la vidéo.', result.status);
      }
    } else if (thumbnailBlob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const abort = () => xhr.abort();
        xhr.open('PUT', upload.thumbnailUploadUrl);
        configureWebUploadRequest(xhr, upload.thumbnailUploadUrl);
        xhr.setRequestHeader('Content-Type', upload.thumbnailContentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(90 + Math.min(10, Math.round(event.loaded / event.total * 10)));
        };
        xhr.onload = () => {
          signal?.removeEventListener('abort', abort);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('VIDEO_THUMBNAIL_UPLOAD_FAILED', 'Le serveur a refusé la miniature vidéo.', xhr.status));
        };
        xhr.onerror = () => {
          signal?.removeEventListener('abort', abort);
          reject(new ApiClientError('VIDEO_THUMBNAIL_UPLOAD_FAILED', 'Impossible d’envoyer la miniature de la vidéo.'));
        };
        xhr.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(thumbnailBlob);
      });
    }
    onProgress(100);
    return upload.mediaId;
  },

  async uploadDocument(
    conversationId: string,
    document: {
      uri: string;
      blob?: Blob;
      mimeType: string;
      fileName: string;
      size: number;
      caption: string;
    },
    accessToken: string,
    signal?: AbortSignal,
    onProgress: (percent: number) => void = () => {},
  ): Promise<string> {
    const nativeFile = Platform.OS === 'web' ? null : new ExpoFile(document.uri);
    let blob = document.blob;
    let size = document.size;
    if (nativeFile) {
      if (!nativeFile.exists || nativeFile.size === null || nativeFile.size === 0) {
        throw new ApiClientError('DOCUMENT_READ_FAILED', 'Le document en attente est introuvable.');
      }
      size = nativeFile.size;
    } else if (!blob) {
      const response = await fetchSessionResource(document.uri, { signal });
      if (!response.ok) throw new ApiClientError('DOCUMENT_READ_FAILED', 'Impossible de lire le document sélectionné.', response.status);
      blob = await response.blob();
      size = blob.size;
    } else {
      size = blob.size;
    }
    if (size <= 0 || size > 50 * 1024 * 1024) {
      throw new ApiClientError('DOCUMENT_TOO_LARGE', 'Le document doit peser 50 Mo ou moins.');
    }
    const upload = await request(
      '/api/uploads/sign',
      z.object({
        data: z.object({
          mediaId: z.string().uuid(),
          uploadUrl: z.string().url(),
          method: z.literal('PUT'),
          contentType: z.string().min(1),
          size: z.number().int().positive(),
        }),
      }),
      {
        method: 'POST',
        body: {
          conversationId,
          type: 'document',
          mimeType: document.mimeType,
          fileName: document.fileName,
          size,
          caption: document.caption,
        },
        accessToken,
        signal,
      },
    );
    if (nativeFile) {
      let result: { status: number };
      try {
        result = await nativeFile.upload(upload.uploadUrl, {
          httpMethod: upload.method,
          uploadType: UploadType.BINARY_CONTENT,
          mimeType: upload.contentType,
          headers: { 'Content-Type': upload.contentType },
          signal,
          onProgress: ({ bytesSent, totalBytes }) => {
            if (totalBytes > 0) onProgress(Math.min(100, Math.round(bytesSent / totalBytes * 100)));
          },
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiClientError('DOCUMENT_UPLOAD_FAILED', 'Impossible d’envoyer le document. Il reste en attente pour réessayer.');
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError('DOCUMENT_UPLOAD_FAILED', 'Le serveur a refusé l’envoi du document.', result.status);
      }
    } else if (blob) {
      await new Promise<void>((resolve, reject) => {
        const xhr = trackClientUpload(new XMLHttpRequest());
        const abort = () => xhr.abort();
        xhr.open(upload.method, upload.uploadUrl);
        configureWebUploadRequest(xhr, upload.uploadUrl);
        xhr.setRequestHeader('Content-Type', upload.contentType);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
        };
        xhr.onload = () => {
          signal?.removeEventListener('abort', abort);
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new ApiClientError('DOCUMENT_UPLOAD_FAILED', 'Le serveur a refusé l’envoi du document.', xhr.status));
        };
        xhr.onerror = () => {
          signal?.removeEventListener('abort', abort);
          reject(new ApiClientError('DOCUMENT_UPLOAD_FAILED', 'Impossible d’envoyer le document. Il reste en attente.'));
        };
        xhr.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(new DOMException('Upload aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          return;
        }
        xhr.send(blob);
      });
    }
    onProgress(100);
    return upload.mediaId;
  },

  async getMediaUrl(mediaId: string, accessToken: string) {
    return request(
      `/api/media/${encodeURIComponent(mediaId)}`,
      z.object({
        data: z.object({
          mediaUrl: z.string().url(),
          thumbnailUrl: z.string().url().optional(),
          expiresAt: z.string(),
        }),
      }),
      { accessToken },
    );
  },

  async markAudioListened(conversationId: string, messageId: string, accessToken: string) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/listened`,
      z.object({ data: z.object({ messageId: z.string(), listened: z.literal(true) }) }),
      { method: 'POST', body: {}, accessToken },
    );
  },

  async markMessagesRead(
    conversationId: string,
    throughMessageId: string,
    accessToken: string,
  ) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/read`,
      z.object({
        data: z.object({ conversationId: z.string(), throughMessageId: z.string() }),
      }),
      { method: 'POST', body: { throughMessageId }, accessToken },
    );
  },

  async reactToMessage(
    conversationId: string,
    messageId: string,
    emoji: '❤️' | '😂' | '👍' | '🙏' | '😮' | '😢',
    accessToken: string,
  ) {
    return request(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      z.object({
        data: z.object({
          messageId: z.string(),
          reactions: messageSchema.shape.reactions,
        }),
      }),
      { method: 'POST', body: { emoji }, accessToken },
    );
  },
};

export const pushApi = {
  async register(
    token: string,
    platform: 'android' | 'ios',
    preferences: { showPreview: boolean; sound: boolean; vibration: boolean },
    installationId: string,
    previousToken: string | null,
    accessToken: string,
  ) {
    return request('/api/push/register', z.object({
      data: z.object({ registered: z.literal(true) }),
    }), {
      method: 'POST',
      body: { token, platform, ...preferences, installationId, ...(previousToken ? { previousToken } : {}) },
      accessToken,
    });
  },

  async unregister(installationId: string | null, token: string | null, accessToken: string) {
    return request('/api/push/register', z.object({
      data: z.object({ registered: false }),
    }), {
      method: 'DELETE',
      body: { ...(installationId ? { installationId } : {}), ...(token ? { token } : {}) },
      accessToken,
    });
  },
};

export const syncApi = {
  async changes(accessToken: string, since: number, signal?: AbortSignal) {
    const params = new URLSearchParams({ since: String(since), limit: '100' });
    return request(
      `/api/sync?${params.toString()}`,
      z.object({
        data: z.object({
          events: z.array(syncEventSchema),
          nextCursor: z.number().int().nonnegative(),
          hasMore: z.boolean(),
        }),
      }),
      { accessToken, signal },
    );
  },
};

export const storyApi = {
  async list(accessToken: string): Promise<StoryFeed> {
    const snapshot = await this.sync(accessToken);
    return {
      myStories: snapshot.myStories,
      recent: snapshot.recent,
      viewed: snapshot.viewed,
    };
  },

  async sync(
    accessToken: string,
    since = 0,
    onResponse?: (response: Response) => void,
    diagnosticAction?: ClientActionDiagnostic,
  ): Promise<StorySyncSnapshot> {
    const data = await request(`/api/stories/feed?since=${since}`, storiesSyncSchema, {
      accessToken,
      onResponse,
      diagnosticAction,
    });
    return normalizeStorySnapshot(data);
  },

  async listContacts(accessToken: string) {
    return (await request('/api/stories/contacts', storyContactsSchema, { accessToken })).contacts;
  },

  async getPrivacy(accessToken: string): Promise<StoryPrivacy> {
    return request('/api/stories/privacy', storyPrivacySchema, { accessToken });
  },

  async updatePrivacy(
    input: { mode: StoryPrivacy['mode']; memberIds: string[] },
    accessToken: string,
  ) {
    return request('/api/stories/privacy', z.object({
      data: z.object({
        mode: z.enum(['contacts', 'except', 'selected']),
        memberIds: z.array(z.string()),
      }),
    }), { method: 'PATCH', body: input, accessToken });
  },

  async createSharedPost(
    input: { postId: string; caption?: string; backgroundColor?: string },
    accessToken: string,
  ): Promise<Story> {
    const storyId = Crypto.randomUUID();
    try {
      const response = await request('/api/stories', z.object({
        data: z.object({ story: storySchema }),
      }), {
        method: 'POST',
        body: {
          type: 'post',
          postId: input.postId,
          caption: input.caption ?? '',
          backgroundColor: input.backgroundColor ?? '#155B45',
          storyId,
        },
        accessToken,
      });
      return response.story;
    } catch (error) {
      if (mayHaveCommitted(error)) {
        try {
          const published = await findPublishedStory(storyId, accessToken);
          if (published) return published;
        } catch (confirmationError) {
          console.warn('Impossible de confirmer la publication de la story après une réponse ambiguë.', confirmationError);
        }
      }
      throw error;
    }
  },

  async createText(
    input: {
      text: string;
      caption?: string;
      backgroundColor: string;
      pattern: 'none' | 'adinkra';
      font: 'sans' | 'serif' | 'rounded';
    },
    accessToken: string,
    diagnosticAction?: ClientActionDiagnostic,
  ): Promise<Story> {
    const storyId = Crypto.randomUUID();
    try {
      const response = await request('/api/stories', z.object({
        data: z.object({ story: storySchema }),
      }), {
        method: 'POST',
        body: { type: 'text', ...input, storyId },
        accessToken,
        diagnosticAction,
      });
      return response.story;
    } catch (error) {
      if (mayHaveCommitted(error)) {
        try {
          const published = await findPublishedStory(storyId, accessToken);
          if (published) return published;
        } catch (confirmationError) {
          console.warn('Impossible de confirmer la publication de la story après une réponse ambiguë.', confirmationError);
        }
      }
      throw error;
    }
  },

  async createMedia(
    input: {
      type: 'photo' | 'video';
      storyId?: string;
      uri: string;
      file?: Blob;
      thumbnailFile?: Blob;
      contentType: string;
      size: number;
      width: number;
      height: number;
      thumbnailUri?: string;
      caption?: string;
      durationSeconds?: number;
    },
    accessToken: string,
    onProgress: (progress: number) => void,
    diagnosticAction?: ClientActionDiagnostic,
    signal?: AbortSignal,
  ): Promise<Story> {
    const storyId = input.storyId ?? Crypto.randomUUID();
    const requestBody = input.type === 'video'
      ? {
          type: 'video' as const,
          storyId,
          contentType: input.contentType,
          size: input.size,
          width: input.width,
          height: input.height,
          caption: input.caption ?? '',
          durationSeconds: input.durationSeconds ?? 0,
        }
      : {
          type: 'photo' as const,
          storyId,
          contentType: input.contentType,
          size: input.size,
          width: input.width,
          height: input.height,
          caption: input.caption ?? '',
        };
    try {
      const created = await request('/api/stories', z.object({
        data: z.object({
          upload: z.object({
            storyId: z.string(),
            uploaded: z.boolean().default(false),
            uploadUrl: z.string().url(),
            method: z.literal('PUT'),
            contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime']),
            maxBytes: z.number().int(),
            thumbnailUploadUrl: z.string().url().nullable(),
            expiresAt: z.string(),
          }),
          expiresAt: z.string(),
        }),
      }), {
        method: 'POST',
        body: requestBody,
        accessToken,
        diagnosticAction,
      });
      if (input.type === 'video' && !created.upload.uploaded) {
        if (!input.thumbnailUri || !created.upload.thumbnailUploadUrl) {
          throw new ApiClientError('STORY_THUMBNAIL_REQUIRED', 'La miniature vidéo est absente.');
        }
        const thumbnail = await uploadStoryBlob(
          input.thumbnailUri,
          input.thumbnailFile,
          created.upload.thumbnailUploadUrl,
          'image/jpeg',
          2 * 1024 * 1024,
          (progress) => onProgress(Math.round(progress * 0.15)),
          diagnosticAction,
          signal,
        );
        if (thumbnail.status < 200 || thumbnail.status >= 300) {
          throw new ApiClientError('STORY_THUMBNAIL_UPLOAD_FAILED', 'Impossible d’envoyer la miniature vidéo. Réessaie.', thumbnail.status, thumbnail.requestId);
        }
      }
      if (!created.upload.uploaded) {
        const result = await uploadStoryBlob(
          input.uri,
          input.file,
          created.upload.uploadUrl,
          created.upload.contentType,
          created.upload.maxBytes,
          (progress) => onProgress(input.type === 'video' ? 15 + Math.round(progress * 0.85) : progress),
          diagnosticAction,
          signal,
        );
        if (result.status < 200 || result.status >= 300) {
          let payload: unknown;
          try {
            payload = JSON.parse(result.body);
          } catch (error) {
            if (error instanceof SyntaxError) {
              throw new ApiClientError('STORY_MEDIA_UPLOAD_FAILED', 'Impossible de confirmer l’envoi du média.', result.status, result.requestId);
            }
            throw error;
          }
          const failure = errorResponseSchema.safeParse(payload);
          if (failure.success) {
            throw new ApiClientError(
              failure.data.error.code,
              failure.data.error.message,
              result.status,
              result.requestId ?? failure.data.request_id,
            );
          }
          throw new ApiClientError('STORY_MEDIA_UPLOAD_FAILED', 'Impossible de publier cette story.', result.status, result.requestId);
        }
      }
      onProgress(98);
      const response = await request(`/api/stories/${encodeURIComponent(storyId)}/finalize`, z.object({
        data: z.object({ story: storySchema }),
      }), { method: 'POST', body: {}, accessToken, diagnosticAction, signal });
      if (diagnosticAction) {
        logClientAction(diagnosticAction, 'response-validation-finished', {
          requestNumber: actionRequestCounts.get(diagnosticAction.id),
          status: 201,
        });
      }
      onProgress(100);
      return response.story;
    } catch (error) {
      if (mayHaveCommitted(error)) {
        try {
          const published = await findPublishedStory(storyId, accessToken);
          if (published) return published;
        } catch (confirmationError) {
          console.warn('Impossible de confirmer la publication de la story après une réponse ambiguë.', confirmationError);
        }
      }
      throw error;
    }
  },

  async markViewed(storyId: string, accessToken: string) {
    return request(`/api/stories/${encodeURIComponent(storyId)}/view`, z.object({
      data: z.object({
        storyId: z.string(),
        viewed: z.literal(true),
        newlyViewed: z.boolean(),
      }),
    }), { method: 'POST', accessToken });
  },

  async listViews(storyId: string, accessToken: string) {
    return request(`/api/stories/${encodeURIComponent(storyId)}/views`, z.object({
      data: z.object({
        storyId: z.string(),
        count: z.number().int().nonnegative(),
        viewers: z.array(z.object({
          id: z.string(),
          displayName: z.string().nullable(),
          isVerified: z.boolean().default(false),
          avatarUrl: z.string().nullable(),
          viewedAt: z.string().nullable(),
        })),
      }),
    }), { accessToken });
  },

  async delete(storyId: string, accessToken: string) {
    return request(`/api/stories/${encodeURIComponent(storyId)}`, z.object({
      data: z.object({ storyId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', accessToken });
  },

  async deleteUpload(storyId: string, accessToken: string) {
    return request(`/api/stories/upload/${encodeURIComponent(storyId)}`, z.object({
      data: z.object({ storyId: z.string(), deleted: z.literal(true) }),
    }), { method: 'DELETE', accessToken });
  },
};

export const statusApi = {
  async list(accessToken: string): Promise<{ myStatuses: StatusUpdate[]; users: StatusGroup[] }> {
    return request('/api/statuses', statusesResponseSchema, { accessToken });
  },

  async createText(text: string, accessToken: string): Promise<StatusUpdate> {
    const result = await request('/api/statuses', z.object({
      data: z.object({ status: statusSchema }),
    }), {
      method: 'POST',
      body: { text },
      accessToken,
    });
    return result.status;
  },

  async createMedia(
    media: Blob,
    filename: string,
    text: string,
    accessToken: string,
  ): Promise<StatusUpdate> {
    const form = new FormData();
    form.append('media', media, filename);
    if (text.trim()) form.append('text', text.trim());
    const result = await request('/api/statuses/media', z.object({
      data: z.object({ status: statusSchema }),
    }), {
      method: 'POST',
      body: form,
      accessToken,
    });
    return result.status;
  },

  async delete(statusId: string, accessToken: string): Promise<void> {
    await request(
      `/api/statuses/${encodeURIComponent(statusId)}`,
      z.object({ data: z.object({ id: z.string(), deleted: z.literal(true) }) }),
      { method: 'DELETE', accessToken },
    );
  },
};

export async function openConversationSocket(
  conversationId: string,
  accessToken: string,
  deviceId: string,
  signal?: AbortSignal,
): Promise<WebSocket> {
  const { ticket } = await conversationApi.createSocketTicket(accessToken, deviceId, conversationId, signal);
  const url = new URL(
    `${getApiBaseUrl()}/api/conversations/${encodeURIComponent(conversationId)}/socket`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url.toString(), ['mboa', 'mboa.v2', `mboa.ticket.${ticket}`]);
}

export async function openInboxSocket(
  accessToken: string,
  deviceId: string,
  signal?: AbortSignal,
): Promise<WebSocket> {
  const { ticket } = await conversationApi.createSocketTicket(accessToken, deviceId, undefined, signal);
  const url = new URL(`${getApiBaseUrl()}/api/conversations/socket`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url.toString(), ['mboa', 'mboa.v2', `mboa.ticket.${ticket}`]);
}

export function createRealtimeDeviceId(): string {
  return Crypto.randomUUID();
}
