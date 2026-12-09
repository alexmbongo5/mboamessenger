ALTER TABLE participants ADD COLUMN archived INTEGER NOT NULL DEFAULT 0
  CHECK (archived IN (0, 1));
ALTER TABLE participants ADD COLUMN deleted_at TEXT;
ALTER TABLE participants ADD COLUMN cleared_before_seq INTEGER NOT NULL DEFAULT 0
  CHECK (cleared_before_seq >= 0);
ALTER TABLE participants ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0
  CHECK (pinned IN (0, 1));
ALTER TABLE participants ADD COLUMN muted_until INTEGER;

ALTER TABLE conversations ADD COLUMN pair_key TEXT;
ALTER TABLE conversations ADD COLUMN last_message_seq INTEGER NOT NULL DEFAULT 0
  CHECK (last_message_seq >= 0);
ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0
  CHECK (seq >= 0);

UPDATE messages AS current_message
SET seq = (
  SELECT COUNT(*)
  FROM messages AS preceding_message
  WHERE preceding_message.conversation_id = current_message.conversation_id
    AND (
      preceding_message.created_at < current_message.created_at
      OR (
        preceding_message.created_at = current_message.created_at
        AND preceding_message.id <= current_message.id
      )
    )
);

UPDATE conversations
SET last_message_seq = COALESCE((
  SELECT MAX(messages.seq)
  FROM messages
  WHERE messages.conversation_id = conversations.id
), 0);

UPDATE participants
SET archived = CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END,
    pinned = CASE WHEN pinned_at IS NULL THEN 0 ELSE 1 END,
    deleted_at = COALESCE(deleted_at, hidden_at),
    cleared_before_seq = CASE
      WHEN hidden_at IS NOT NULL THEN COALESCE((
        SELECT MAX(messages.seq)
        FROM messages
        WHERE messages.conversation_id = participants.conversation_id
      ), 0)
      ELSE cleared_before_seq
    END,
    muted_until = COALESCE(
      muted_until,
      (
        SELECT CASE
          WHEN mutes.muted_until IS NULL THEN 0
          ELSE mutes.muted_until
        END
        FROM mutes
        WHERE mutes.conversation_id = participants.conversation_id
          AND mutes.user_id = participants.user_id
      )
    );

CREATE TABLE migration_direct_pairs_0021 AS
WITH direct_members AS (
  SELECT
    conversation_id,
    MIN(user_id) AS first_user_id,
    MAX(user_id) AS second_user_id,
    COUNT(*) AS member_count
  FROM participants
  GROUP BY conversation_id
),
ranked_directs AS (
  SELECT
    conversations.id,
    'direct:' ||
      LENGTH(direct_members.first_user_id) || ':' || direct_members.first_user_id || ':' ||
      LENGTH(direct_members.second_user_id) || ':' || direct_members.second_user_id AS pair_key,
    ROW_NUMBER() OVER (
      PARTITION BY direct_members.first_user_id, direct_members.second_user_id
      ORDER BY
        CASE
          WHEN conversations.id = 'direct_' || direct_members.first_user_id || '_' || direct_members.second_user_id
            THEN 0
          ELSE 1
        END,
        conversations.created_at,
        conversations.id
    ) AS pair_rank
  FROM conversations
  JOIN direct_members ON direct_members.conversation_id = conversations.id
  WHERE conversations.type = 'direct'
    AND direct_members.member_count = 2
)
SELECT
  id,
  pair_key,
  FIRST_VALUE(id) OVER (
    PARTITION BY pair_key
    ORDER BY pair_rank
  ) AS canonical_id,
  pair_rank
FROM ranked_directs;

CREATE TABLE migration_direct_cutoffs_0021 AS
WITH cutoff_candidates AS (
  SELECT
    direct_pairs.pair_key,
    participants.user_id,
    messages.created_at,
    messages.id,
    ROW_NUMBER() OVER (
      PARTITION BY direct_pairs.pair_key, participants.user_id
      ORDER BY messages.created_at DESC, messages.id DESC
    ) AS cutoff_rank
  FROM migration_direct_pairs_0021 AS direct_pairs
  JOIN participants ON participants.conversation_id = direct_pairs.id
  JOIN messages ON messages.conversation_id = participants.conversation_id
  WHERE (
    participants.deleted_at IS NOT NULL
    OR participants.cleared_before_seq > 0
  )
    AND messages.seq <= CASE
      WHEN participants.hidden_at IS NOT NULL THEN (
        SELECT COALESCE(MAX(hidden_message.seq), 0)
        FROM messages AS hidden_message
        WHERE hidden_message.conversation_id = participants.conversation_id
      )
      ELSE participants.cleared_before_seq
    END
)
SELECT pair_key, user_id, created_at, id
FROM cutoff_candidates
WHERE cutoff_rank = 1;

CREATE TABLE migration_conversation_merge_0021 AS
SELECT id AS old_id, canonical_id AS new_id, pair_key
FROM migration_direct_pairs_0021
WHERE id != canonical_id;

INSERT INTO participants (
  conversation_id,
  user_id,
  role,
  joined_at,
  archived_at,
  pinned_at,
  muted_at,
  last_read_at,
  hidden_at,
  archived,
  deleted_at,
  cleared_before_seq,
  pinned,
  muted_until
)
SELECT
  migration_conversation_merge_0021.new_id,
  participants.user_id,
  participants.role,
  participants.joined_at,
  participants.archived_at,
  participants.pinned_at,
  participants.muted_at,
  participants.last_read_at,
  participants.hidden_at,
  participants.archived,
  participants.deleted_at,
  participants.cleared_before_seq,
  participants.pinned,
  participants.muted_until
FROM participants
JOIN migration_conversation_merge_0021
  ON migration_conversation_merge_0021.old_id = participants.conversation_id
WHERE true
ON CONFLICT(conversation_id, user_id) DO UPDATE SET
  role = CASE
    WHEN participants.role = 'admin' OR excluded.role = 'admin' THEN 'admin'
    ELSE 'member'
  END,
  joined_at = MIN(participants.joined_at, excluded.joined_at),
  archived_at = COALESCE(participants.archived_at, excluded.archived_at),
  pinned_at = COALESCE(participants.pinned_at, excluded.pinned_at),
  muted_at = COALESCE(participants.muted_at, excluded.muted_at),
  last_read_at = CASE
    WHEN participants.last_read_at IS NULL THEN excluded.last_read_at
    WHEN excluded.last_read_at IS NULL THEN participants.last_read_at
    ELSE MAX(participants.last_read_at, excluded.last_read_at)
  END,
  hidden_at = COALESCE(participants.hidden_at, excluded.hidden_at),
  archived = MAX(participants.archived, excluded.archived),
  deleted_at = CASE
    WHEN participants.deleted_at IS NULL THEN excluded.deleted_at
    WHEN excluded.deleted_at IS NULL THEN participants.deleted_at
    ELSE MAX(participants.deleted_at, excluded.deleted_at)
  END,
  cleared_before_seq = MAX(participants.cleared_before_seq, excluded.cleared_before_seq),
  pinned = MAX(participants.pinned, excluded.pinned),
  muted_until = CASE
    WHEN participants.muted_until = 0 OR excluded.muted_until = 0 THEN 0
    WHEN participants.muted_until IS NULL THEN excluded.muted_until
    WHEN excluded.muted_until IS NULL THEN participants.muted_until
    ELSE MAX(participants.muted_until, excluded.muted_until)
  END;

CREATE TABLE migration_message_merge_sequences_0021 AS
SELECT
  messages.id,
  migration_conversation_merge_0021.new_id AS conversation_id,
  (
    SELECT COALESCE(MAX(canonical_message.seq), 0)
    FROM messages AS canonical_message
    WHERE canonical_message.conversation_id = migration_conversation_merge_0021.new_id
  ) + ROW_NUMBER() OVER (
    PARTITION BY migration_conversation_merge_0021.new_id
    ORDER BY messages.created_at, messages.id
  ) AS seq
FROM messages
JOIN migration_conversation_merge_0021
  ON migration_conversation_merge_0021.old_id = messages.conversation_id;

UPDATE messages
SET client_message_id = NULL
WHERE id IN (
  SELECT duplicate_message.id
  FROM (
    SELECT
      messages.id,
      ROW_NUMBER() OVER (
        PARTITION BY
          COALESCE(merge.new_id, messages.conversation_id),
          messages.sender_id,
          messages.client_message_id
        ORDER BY messages.created_at, messages.id
      ) AS client_id_rank
    FROM messages
    LEFT JOIN migration_conversation_merge_0021 AS merge
      ON merge.old_id = messages.conversation_id
    WHERE messages.client_message_id IS NOT NULL
  ) AS duplicate_message
  WHERE duplicate_message.client_id_rank > 1
);

UPDATE messages
SET conversation_id = (
      SELECT migration_message_merge_sequences_0021.conversation_id
      FROM migration_message_merge_sequences_0021
      WHERE migration_message_merge_sequences_0021.id = messages.id
    ),
    seq = (
      SELECT migration_message_merge_sequences_0021.seq
      FROM migration_message_merge_sequences_0021
      WHERE migration_message_merge_sequences_0021.id = messages.id
    )
WHERE id IN (SELECT id FROM migration_message_merge_sequences_0021);

UPDATE media
SET conversation_id = (
  SELECT migration_conversation_merge_0021.new_id
  FROM migration_conversation_merge_0021
  WHERE migration_conversation_merge_0021.old_id = media.conversation_id
)
WHERE conversation_id IN (SELECT old_id FROM migration_conversation_merge_0021);

INSERT INTO mutes (conversation_id, user_id, muted_until, created_at)
SELECT
  migration_conversation_merge_0021.new_id,
  mutes.user_id,
  mutes.muted_until,
  mutes.created_at
FROM mutes
JOIN migration_conversation_merge_0021
  ON migration_conversation_merge_0021.old_id = mutes.conversation_id
WHERE true
ON CONFLICT(conversation_id, user_id) DO UPDATE SET
  muted_until = CASE
    WHEN mutes.muted_until IS NULL OR excluded.muted_until IS NULL THEN NULL
    ELSE MAX(mutes.muted_until, excluded.muted_until)
  END,
  created_at = MAX(mutes.created_at, excluded.created_at);

DELETE FROM mutes
WHERE conversation_id IN (SELECT old_id FROM migration_conversation_merge_0021);

UPDATE group_avatar_uploads
SET conversation_id = (
  SELECT migration_conversation_merge_0021.new_id
  FROM migration_conversation_merge_0021
  WHERE migration_conversation_merge_0021.old_id = group_avatar_uploads.conversation_id
)
WHERE conversation_id IN (SELECT old_id FROM migration_conversation_merge_0021);

INSERT INTO group_avatar_rate_limits (
  conversation_id, user_id, window_started_at, request_count
)
SELECT
  migration_conversation_merge_0021.new_id,
  group_avatar_rate_limits.user_id,
  group_avatar_rate_limits.window_started_at,
  group_avatar_rate_limits.request_count
FROM group_avatar_rate_limits
JOIN migration_conversation_merge_0021
  ON migration_conversation_merge_0021.old_id = group_avatar_rate_limits.conversation_id
WHERE true
ON CONFLICT(conversation_id, user_id) DO UPDATE SET
  window_started_at = MIN(group_avatar_rate_limits.window_started_at, excluded.window_started_at),
  request_count = MAX(group_avatar_rate_limits.request_count, excluded.request_count);

DELETE FROM group_avatar_rate_limits
WHERE conversation_id IN (SELECT old_id FROM migration_conversation_merge_0021);

CREATE TABLE migration_group_avatar_event_versions_0021 AS
SELECT
  group_avatar_events.id,
  migration_conversation_merge_0021.new_id AS conversation_id,
  (
    SELECT COALESCE(MAX(canonical_event.avatar_version), 0)
    FROM group_avatar_events AS canonical_event
    WHERE canonical_event.conversation_id = migration_conversation_merge_0021.new_id
  ) + ROW_NUMBER() OVER (
    PARTITION BY migration_conversation_merge_0021.new_id
    ORDER BY group_avatar_events.avatar_version, group_avatar_events.id
  ) AS avatar_version
FROM group_avatar_events
JOIN migration_conversation_merge_0021
  ON migration_conversation_merge_0021.old_id = group_avatar_events.conversation_id;

UPDATE group_avatar_events
SET conversation_id = (
      SELECT migration_group_avatar_event_versions_0021.conversation_id
      FROM migration_group_avatar_event_versions_0021
      WHERE migration_group_avatar_event_versions_0021.id = group_avatar_events.id
    ),
    avatar_version = (
      SELECT migration_group_avatar_event_versions_0021.avatar_version
      FROM migration_group_avatar_event_versions_0021
      WHERE migration_group_avatar_event_versions_0021.id = group_avatar_events.id
    )
WHERE id IN (SELECT id FROM migration_group_avatar_event_versions_0021);

UPDATE websocket_tickets
SET conversation_id = (
  SELECT migration_conversation_merge_0021.new_id
  FROM migration_conversation_merge_0021
  WHERE migration_conversation_merge_0021.old_id = websocket_tickets.conversation_id
)
WHERE conversation_id IN (SELECT old_id FROM migration_conversation_merge_0021);

UPDATE conversations
SET updated_at = MAX(
  updated_at,
  COALESCE((
    SELECT MAX(duplicate_conversation.updated_at)
    FROM migration_conversation_merge_0021
    JOIN conversations AS duplicate_conversation
      ON duplicate_conversation.id = migration_conversation_merge_0021.old_id
    WHERE migration_conversation_merge_0021.new_id = conversations.id
  ), updated_at)
),
avatar_version = MAX(
  avatar_version,
  COALESCE((
    SELECT MAX(group_avatar_events.avatar_version)
    FROM group_avatar_events
    WHERE group_avatar_events.conversation_id = conversations.id
  ), avatar_version)
)
WHERE id IN (
  SELECT id FROM migration_direct_pairs_0021 WHERE pair_rank = 1
);

DELETE FROM conversations
WHERE id IN (SELECT old_id FROM migration_conversation_merge_0021);

UPDATE conversations
SET pair_key = (
  SELECT migration_direct_pairs_0021.pair_key
  FROM migration_direct_pairs_0021
  WHERE migration_direct_pairs_0021.id = conversations.id
)
WHERE id IN (
  SELECT id FROM migration_direct_pairs_0021 WHERE pair_rank = 1
);

UPDATE participants
SET cleared_before_seq = COALESCE((
  SELECT MAX(messages.seq)
  FROM migration_direct_pairs_0021 AS direct_pairs
  JOIN migration_direct_cutoffs_0021 AS cutoffs
    ON cutoffs.pair_key = direct_pairs.pair_key
   AND cutoffs.user_id = participants.user_id
  JOIN messages
    ON messages.conversation_id = direct_pairs.canonical_id
   AND (
     messages.created_at < cutoffs.created_at
     OR (messages.created_at = cutoffs.created_at AND messages.id <= cutoffs.id)
   )
  WHERE direct_pairs.canonical_id = participants.conversation_id
), 0)
WHERE participants.conversation_id IN (
  SELECT canonical_id FROM migration_direct_pairs_0021
);

UPDATE conversations
SET last_message_seq = COALESCE((
  SELECT MAX(messages.seq)
  FROM messages
  WHERE messages.conversation_id = conversations.id
), 0)
WHERE id IN (
  SELECT canonical_id FROM migration_direct_pairs_0021
);

CREATE UNIQUE INDEX idx_conversations_pair_key
  ON conversations (pair_key)
  WHERE type = 'direct' AND pair_key IS NOT NULL;

CREATE UNIQUE INDEX idx_messages_conversation_seq
  ON messages (conversation_id, seq);

CREATE INDEX idx_participants_user_conversation_state
  ON participants (user_id, archived, deleted_at, pinned, conversation_id);

INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
SELECT participants.user_id, 'conversation', conversations.id, conversations.id, 'upsert'
FROM conversations
JOIN participants ON participants.conversation_id = conversations.id
WHERE conversations.id IN (
  SELECT canonical_id FROM migration_direct_pairs_0021
);

DROP TABLE migration_group_avatar_event_versions_0021;
DROP TABLE migration_message_merge_sequences_0021;
DROP TABLE migration_conversation_merge_0021;
DROP TABLE migration_direct_cutoffs_0021;
DROP TABLE migration_direct_pairs_0021;
