export type LocalConversationFilter = 'main' | 'archived' | 'all' | 'groups';

type ConversationVisibility = {
  type: 'direct' | 'group';
  isDeleted: boolean;
  lastMessageSeq: number;
  clearedBeforeSeq: number;
  isArchived: boolean;
};

type SortableConversation = ConversationVisibility & {
  id: string;
  title: string;
  lastMessageAt: string | null;
};

export function isVisibleInConversationFilter(
  conversation: ConversationVisibility,
  filter: LocalConversationFilter,
): boolean {
  if (filter === 'groups') return conversation.type === 'group';
  if (conversation.isDeleted && conversation.lastMessageSeq <= conversation.clearedBeforeSeq) {
    return false;
  }
  return filter === 'all'
    || (filter === 'archived' ? conversation.isArchived : !conversation.isArchived);
}

export function sortGroupConversations<T extends SortableConversation>(conversations: T[]): T[] {
  return conversations.sort((first, second) =>
    (second.lastMessageAt ?? '').localeCompare(first.lastMessageAt ?? '')
      || first.title.localeCompare(second.title, 'fr', { sensitivity: 'base' })
      || first.id.localeCompare(second.id));
}
