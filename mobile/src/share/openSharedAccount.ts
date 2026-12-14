import type { Conversation } from '../api/client';

type SharedAccountTarget = {
  id: string;
  displayName: string;
  isVerified: boolean;
  avatarUrl: string | null;
};

type SharedAccountDependencies = {
  getTarget: (username: string, accessToken: string) => Promise<SharedAccountTarget>;
  getExistingConversation: (userId: string, accessToken: string) => Promise<Conversation | null>;
  reopenConversation: (
    input: { userId: string; reopen?: boolean },
    accessToken: string,
  ) => Promise<Conversation>;
  getLocalConversations: (scope: 'all') => Promise<Conversation[]>;
  saveConversation: (conversation: Conversation) => Promise<void>;
  createId: () => string;
};

function buildTemporaryConversation(
  target: SharedAccountTarget,
  id: string,
): Conversation {
  return {
    id,
    type: 'direct',
    title: target.displayName,
    description: null,
    updatedAt: new Date().toISOString(),
    peerUserId: target.id,
    peerIsVerified: target.isVerified,
    lastMessage: null,
    lastMessageAt: null,
    lastMessageSenderId: null,
    myRole: 'member',
    memberCount: 2,
    unreadCount: 0,
    isPinned: false,
    isMuted: false,
    isArchived: false,
    isDeleted: false,
    archivedAt: null,
    deletedAt: null,
    clearedBeforeAt: null,
    clearedBeforeSeq: 0,
    lastMessageSeq: 0,
    mutedUntil: null,
    avatarUrl: target.avatarUrl,
    avatarVersion: 0,
    groupInfoPermission: 'admins',
  };
}

export async function openSharedAccount(
  username: string,
  accessToken: string,
  dependencies: SharedAccountDependencies,
): Promise<Conversation> {
  const target = await dependencies.getTarget(username, accessToken);
  const localConversation = (await dependencies.getLocalConversations('all')).find(
    (conversation) => conversation.type === 'direct' && conversation.peerUserId === target.id,
  ) ?? null;

  if (localConversation && !localConversation.isDeleted && !localConversation.isArchived) {
    return localConversation;
  }

  let conversation: Conversation;
  if (localConversation) {
    conversation = await dependencies.reopenConversation(
      { userId: target.id, reopen: true },
      accessToken,
    );
  } else {
    const existing = await dependencies.getExistingConversation(target.id, accessToken);
    conversation = existing
      ? existing.isDeleted || existing.isArchived
        ? await dependencies.reopenConversation({ userId: target.id, reopen: true }, accessToken)
        : existing
      : buildTemporaryConversation(target, dependencies.createId());
  }

  await dependencies.saveConversation(conversation);
  return conversation;
}
