import { describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../src/api/client';
import { openSharedAccount } from '../src/share/openSharedAccount';

const target = {
  id: 'user-456',
  username: 'ama_k',
  displayName: 'Ama K.',
  isVerified: false,
  role: 'user' as const,
  avatarUrl: null,
};

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conversation-1',
    type: 'direct',
    title: 'Ama K.',
    description: null,
    updatedAt: '2026-12-13T00:00:00.000Z',
    peerUserId: target.id,
    peerIsVerified: false,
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
    avatarUrl: null,
    avatarVersion: 0,
    groupInfoPermission: 'admins',
    ...overrides,
  };
}

function dependencies(overrides: Partial<Parameters<typeof openSharedAccount>[2]> = {}) {
  return {
    getTarget: vi.fn(async () => target),
    getExistingConversation: vi.fn(async () => null),
    reopenConversation: vi.fn(async () => conversation()),
    getLocalConversations: vi.fn(async () => []),
    saveConversation: vi.fn(async () => {}),
    createId: () => 'client:test-id',
    ...overrides,
  };
}

describe('shared account conversation opening', () => {
  it('opens a cached conversation without a server lookup', async () => {
    const cached = conversation();
    const getExistingConversation = vi.fn();
    const save = vi.fn();

    const result = await openSharedAccount('ama_k', 'token', dependencies({
      getLocalConversations: vi.fn(async () => [cached]),
      getExistingConversation,
      saveConversation: save,
    }));

    expect(result).toBe(cached);
    expect(getExistingConversation).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('creates a local empty conversation without creating one on the server', async () => {
    const save = vi.fn();

    const result = await openSharedAccount('ama_k', 'token', dependencies({
      saveConversation: save,
    }));

    expect(result).toMatchObject({
      id: 'client:test-id',
      peerUserId: target.id,
      title: target.displayName,
      lastMessage: null,
    });
    expect(save).toHaveBeenCalledWith(result);
  });

  it('reopens a deleted local conversation through the server', async () => {
    const deleted = conversation({ isDeleted: true, deletedAt: '2026-12-12T00:00:00.000Z' });
    const reopened = conversation({ isDeleted: false, deletedAt: null });
    const reopenConversation = vi.fn(async () => reopened);

    await expect(openSharedAccount('ama_k', 'token', dependencies({
      getLocalConversations: vi.fn(async () => [deleted]),
      reopenConversation,
      saveConversation: vi.fn(),
    }))).resolves.toEqual(reopened);
    expect(reopenConversation).toHaveBeenCalledWith({ userId: target.id, reopen: true }, 'token');
  });
});
