export interface Migration {
  version: number
  sql: string
}

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  agent_key       TEXT NOT NULL,
  title           TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  mode            TEXT NOT NULL DEFAULT 'default',
  pinned          INTEGER NOT NULL DEFAULT 0,
  last_preview    TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_last ON sessions(pinned DESC, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_key);

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  role        TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content     TEXT NOT NULL DEFAULT '',
  model       TEXT,
  status      TEXT NOT NULL DEFAULT 'success',
  think_count INTEGER NOT NULL DEFAULT 0,
  call_count  INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_msg   TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS message_steps (
  id          TEXT PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  type        TEXT NOT NULL CHECK(type IN ('think','tool')),
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ok          INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_steps_message ON message_steps(message_id, seq);

CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  read       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`

const KB_SQL = `
CREATE TABLE IF NOT EXISTS kb_documents (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  filename   TEXT NOT NULL DEFAULT '',
  content    TEXT NOT NULL DEFAULT '',
  size       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`

const KB_TAGS_SQL = `ALTER TABLE kb_documents ADD COLUMN tags TEXT NOT NULL DEFAULT '';`

const KB_HASH_SQL = `ALTER TABLE kb_documents ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';`

const SESSION_WORKDIR_SQL = `ALTER TABLE sessions ADD COLUMN work_dir TEXT NOT NULL DEFAULT '';`

const MESSAGE_TOKENS_SQL = `
ALTER TABLE messages ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;
`

const NOTIFICATION_DETAIL_SQL = `ALTER TABLE notifications ADD COLUMN detail TEXT NOT NULL DEFAULT '';`

const GROUP_CHAT_SQL = `
CREATE TABLE IF NOT EXISTS group_chats (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  topic       TEXT NOT NULL DEFAULT '',
  mode        TEXT NOT NULL DEFAULT 'roundtable',
  consensus   TEXT NOT NULL DEFAULT '{"agreed":[],"open":[]}',
  running     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_chat_members (
  group_id   TEXT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
  agent_key  TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT '成员',
  sort       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, agent_key)
);
CREATE TABLE IF NOT EXISTS group_chat_messages (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  role        TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
  agent_key   TEXT,
  role_label  TEXT,
  content     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'success',
  error_msg   TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_messages_group ON group_chat_messages(group_id, seq);
`

const GROUP_FAVORITE_SQL = `
ALTER TABLE group_chats ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_group_chats_favorite ON group_chats(favorite, updated_at DESC);
`

const GROUP_MESSAGE_ATTACHMENTS_SQL = `
ALTER TABLE group_chat_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
`

const MESSAGE_ATTACHMENTS_SQL = `
ALTER TABLE messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
`

const SESSION_OWNER_SQL = `
ALTER TABLE sessions ADD COLUMN owner TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner);
`

export const MIGRATIONS: Migration[] = [
  { version: 1, sql: INIT_SQL },
  { version: 2, sql: KB_SQL },
  { version: 3, sql: KB_TAGS_SQL },
  { version: 4, sql: KB_HASH_SQL },
  { version: 5, sql: SESSION_WORKDIR_SQL },
  { version: 6, sql: MESSAGE_TOKENS_SQL },
  { version: 7, sql: NOTIFICATION_DETAIL_SQL },
  { version: 8, sql: GROUP_CHAT_SQL },
  { version: 9, sql: GROUP_FAVORITE_SQL },
  { version: 10, sql: GROUP_MESSAGE_ATTACHMENTS_SQL },
  { version: 11, sql: MESSAGE_ATTACHMENTS_SQL },
  { version: 12, sql: SESSION_OWNER_SQL }
]
