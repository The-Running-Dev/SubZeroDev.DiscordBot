/**
 * One entry per schema version, oldest first. Entries are never edited once released: a change is a new entry.
 * `clear.schedule_id` arrives with the `schedule` table it refers to.
 */
export const upgrades: readonly string[] = [
  `
CREATE TABLE guild (
  id TEXT PRIMARY KEY,
  joined_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE TABLE clear (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  requested_by TEXT,
  source TEXT NOT NULL CHECK (source IN ('command','dashboard','schedule')),
  method TEXT NOT NULL CHECK (method IN ('inPlace','recreate')),
  filter TEXT NOT NULL,
  cutoff_id TEXT NOT NULL,
  confirmation TEXT CHECK (confirmation IN ('confirmed','skipped')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','finished','cancelled')),
  progress_channel_id TEXT,
  progress_message_id TEXT,
  created_at INTEGER NOT NULL,
  cancel_requested_at INTEGER,
  finished_at INTEGER,
  erase_on_finish TEXT,
  CHECK (source <> 'schedule' OR method = 'inPlace'),
  CHECK ((source = 'schedule') = (confirmation IS NULL))
);
CREATE INDEX clear_by_guild ON clear(guild_id, id);
CREATE INDEX clear_by_end ON clear(finished_at) WHERE finished_at IS NOT NULL;
CREATE TABLE clear_target (
  clear_id TEXT NOT NULL REFERENCES clear(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  channel_id TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','announcement','forum','voice')),
  state TEXT NOT NULL CHECK (state IN ('pending','running','done','failed','cancelled')),
  phase TEXT CHECK (phase IN ('floor','threads','messages','create','deleteOld','finish')),
  include_threads INTEGER NOT NULL,
  floor_id TEXT,
  cursor_id TEXT,
  thread_id TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  threads_deleted INTEGER NOT NULL DEFAULT 0,
  threads_kept INTEGER NOT NULL DEFAULT 0,
  undeletable INTEGER NOT NULL DEFAULT 0,
  count_is_minimum INTEGER NOT NULL DEFAULT 0,
  failure TEXT,
  snapshot TEXT,
  temporary_tag TEXT,
  create_after INTEGER,
  replacement_id TEXT,
  PRIMARY KEY (clear_id, position)
);
CREATE UNIQUE INDEX one_clear_per_channel ON clear_target(channel_id) WHERE state IN ('pending','running');
`,
  'ALTER TABLE clear_target ADD COLUMN thread_reopened INTEGER NOT NULL DEFAULT 0;',
  'CREATE TABLE dashboard_session (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, guild_ids TEXT NOT NULL, expires_at INTEGER NOT NULL);',
  `
CREATE TABLE feature_setting (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  feature TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  config TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (guild_id, feature)
);
CREATE TABLE log_entry (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  posted_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER
);
CREATE INDEX log_by_age ON log_entry(created_at);
CREATE INDEX log_unposted ON log_entry(guild_id, id) WHERE next_attempt_at IS NOT NULL;
`,
];
