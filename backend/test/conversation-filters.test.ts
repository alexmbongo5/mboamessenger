import { describe, expect, it } from 'vitest';
import { isVisibleInConversationFilter } from '../../mobile/src/data/conversationFilters';
import { createAccessToken } from '../src/lib/jwt';
import { app } from '../src/index';

const jwtSecret = 'mboa-test-secret-with-at-least-32-bytes';

function makeConversationListDb(rows: unknown[] = []) {
  const statements: string[] = [];
  const bindings: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) statements.push(sql);
      return {
        bind(...values: unknown[]) {
          if (!sql.includes('SELECT token_version, role, deleted_at FROM users')) bindings.push(values);
          return {
            first: async () => sql.includes('SELECT token_version, role, deleted_at FROM users')
              ? { token_version: 0, role: 'user', deleted_at: null }
              : null,
            all: async () => ({
              success: true,
              results: rows,
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: 0,
                rows_written: 0,
                last_row_id: 0,
                changed_db: false,
                changes: 0,
              },
            }),
          };
        },
      };
    },
  };
  return { db: db as unknown as D1Database, statements, bindings };
}

function makeGroupRecord(id: string, title: string, lastMessageAt: string) {
  return {
    id,
    type: 'group',
    title,
    description: null,
    updated_at: lastMessageAt,
    last_message_seq: 4,
    peer_user_id: null,
    last_message: 'Message récent',
    last_message_at: lastMessageAt,
    last_message_sender_id: 'member-456',
    my_role: 'member',
    member_count: 3,
    unread_count: 0,
    is_pinned: 0,
    pinned_at: null,
    is_muted: 0,
    is_archived: 1,
    is_deleted: 1,
    archived_at: lastMessageAt,
    deleted_at: lastMessageAt,
    cleared_before_seq: 4,
    muted_until: null,
    peer_avatar_url: null,
    avatar_version: 0,
    group_info_permission: 'members',
  };
}

const groupConversation = (overrides: Partial<Parameters<typeof isVisibleInConversationFilter>[0]> = {}) => ({
  type: 'group' as const,
  isDeleted: false,
  lastMessageSeq: 0,
  clearedBeforeSeq: 0,
  isArchived: false,
  ...overrides,
});

describe('local Groups conversation filter', () => {
  it('keeps a deleted conversation visible in Groups while hiding it from All', () => {
    const conversation = groupConversation({
      isDeleted: true,
      lastMessageSeq: 12,
      clearedBeforeSeq: 12,
    });

    expect(isVisibleInConversationFilter(conversation, 'groups')).toBe(true);
    expect(isVisibleInConversationFilter(conversation, 'all')).toBe(false);
    expect(isVisibleInConversationFilter(conversation, 'main')).toBe(false);
  });

  it('includes archived active groups in Groups and preserves the archive filter', () => {
    const conversation = groupConversation({ isArchived: true });

    expect(isVisibleInConversationFilter(conversation, 'groups')).toBe(true);
    expect(isVisibleInConversationFilter(conversation, 'archived')).toBe(true);
    expect(isVisibleInConversationFilter(conversation, 'main')).toBe(false);
  });

  it('keeps deleted one-to-one conversations out of Groups', () => {
    const conversation = groupConversation({
      type: 'direct',
      isDeleted: true,
      lastMessageSeq: 8,
      clearedBeforeSeq: 8,
    });

    expect(isVisibleInConversationFilter(conversation, 'groups')).toBe(false);
    expect(isVisibleInConversationFilter(conversation, 'all')).toBe(false);
  });

  it('does not reintroduce a group absent from the active-membership cache', () => {
    const groupsWithActiveMembership = [
      groupConversation({ isDeleted: true, lastMessageSeq: 4, clearedBeforeSeq: 4 }),
    ];

    expect(groupsWithActiveMembership.filter((conversation) =>
      isVisibleInConversationFilter(conversation, 'groups'),
    )).toHaveLength(1);
    expect([].filter((conversation) =>
      isVisibleInConversationFilter(conversation, 'groups'),
    )).toHaveLength(0);
  });

  it('queries group memberships independently of deletion and archive filters', async () => {
    const { db, statements, bindings } = makeConversationListDb();
    const token = await createAccessToken('member-123', jwtSecret);
    const response = await app.request(
      '/api/conversations?type=groups&limit=100',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { conversations: [], nextCursor: null } });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('JOIN participants AS mine');
    expect(statements[0]).toContain('OR (? = 1 AND c.type = \'group\')');
    expect(statements[0]).toContain('? = 1\n         OR\n         mine.deleted_at IS NULL');
    expect(statements[0]).toContain('THEN title END COLLATE NOCASE ASC');
    expect(bindings[0]).toContain(1);
    expect(bindings[0]).toHaveLength((statements[0].match(/\?/g) ?? []).length);
  });

  it('paginates archived and deleted groups by last message then name', async () => {
    const records = [
      makeGroupRecord('group-a', 'Alpha', '2026-11-10T12:00:00.000Z'),
      makeGroupRecord('group-b', 'Beta', '2026-11-10T11:00:00.000Z'),
    ];
    const { db, statements, bindings } = makeConversationListDb(records);
    const token = await createAccessToken('member-123', jwtSecret);
    const response = await app.request(
      '/api/conversations?type=groups&limit=1',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      },
    );
    const page = await response.json() as {
      data: { conversations: Array<{ id: string }>; nextCursor: string | null };
    };

    expect(response.status).toBe(200);
    expect(page.data.conversations.map((conversation) => conversation.id)).toEqual(['group-a']);
    expect(page.data.nextCursor).toBe(encodeURIComponent(JSON.stringify({
      lastMessageAt: '2026-11-10T12:00:00.000Z',
      title: 'Alpha',
      id: 'group-a',
    })));
    expect(bindings[0]).toHaveLength((statements[0].match(/\?/g) ?? []).length);

    const cursorQuery = new URLSearchParams({
      type: 'groups',
      limit: '1',
      cursor: page.data.nextCursor!,
    });
    await app.request(
      `/api/conversations?${cursorQuery}`,
      { headers: { Authorization: `Bearer ${token}` } },
      {
        DB: db,
        JWT_SECRET: jwtSecret,
        CONVERSATIONS: {} as DurableObjectNamespace,
      },
    );
    expect(bindings[1]).toContain('2026-11-10T12:00:00.000Z');
    expect(bindings[1]).toContain('Alpha');
    expect(bindings[1]).toContain('group-a');
    expect(bindings[1]).toHaveLength((statements[1].match(/\?/g) ?? []).length);
  });
});
