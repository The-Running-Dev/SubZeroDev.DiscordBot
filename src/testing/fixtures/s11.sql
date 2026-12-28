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
  replacement_id TEXT, thread_reopened INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (clear_id, position)
);
CREATE TABLE dashboard_session (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, guild_ids TEXT NOT NULL, expires_at INTEGER NOT NULL);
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
CREATE INDEX clear_by_guild ON clear(guild_id, id);
CREATE INDEX clear_by_end ON clear(finished_at) WHERE finished_at IS NOT NULL;
CREATE UNIQUE INDEX one_clear_per_channel ON clear_target(channel_id) WHERE state IN ('pending','running');
CREATE INDEX log_by_age ON log_entry(created_at);
CREATE INDEX log_unposted ON log_entry(guild_id, id) WHERE next_attempt_at IS NOT NULL;
INSERT INTO guild (id, joined_at, removed_at) VALUES ('100', 1798424601020, NULL);
INSERT INTO clear (id, guild_id, requested_by, source, method, filter, cutoff_id, confirmation, status, progress_channel_id, progress_message_id, created_at, cancel_requested_at, finished_at, erase_on_finish) VALUES ('0my6nknr6b9b572ef93a9122cc88f', '100', '400', 'command', 'inPlace', '{"keepPinned":false}', '1586932541464510464', 'confirmed', 'finished', '200', NULL, 1798424601666, NULL, 1798424601692, NULL);
INSERT INTO clear (id, guild_id, requested_by, source, method, filter, cutoff_id, confirmation, status, progress_channel_id, progress_message_id, created_at, cancel_requested_at, finished_at, erase_on_finish) VALUES ('0my6nknsqef35562f02f90c97e55f', '100', '400', 'command', 'inPlace', '{"keepPinned":false}', '1586932541699391488', 'confirmed', 'running', '200', NULL, 1798424601722, NULL, NULL, NULL);
INSERT INTO clear_target (clear_id, position, channel_id, channel_name, kind, state, phase, include_threads, floor_id, cursor_id, thread_id, deleted, threads_deleted, threads_kept, undeletable, count_is_minimum, failure, snapshot, temporary_tag, create_after, replacement_id, thread_reopened) VALUES ('0my6nknr6b9b572ef93a9122cc88f', 0, '200', 'general', 'text', 'done', 'messages', 1, NULL, '1586570153506635778', NULL, 3, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0);
INSERT INTO clear_target (clear_id, position, channel_id, channel_name, kind, state, phase, include_threads, floor_id, cursor_id, thread_id, deleted, threads_deleted, threads_kept, undeletable, count_is_minimum, failure, snapshot, temporary_tag, create_after, replacement_id, thread_reopened) VALUES ('0my6nknsqef35562f02f90c97e55f', 0, '200', 'general', 'text', 'running', 'messages', 1, NULL, '1586570153791848455', NULL, 5, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0);
INSERT INTO dashboard_session (token_hash, user_id, guild_ids, expires_at) VALUES ('f35a87a4f7909d14db4dd598146f4bac0e0cb32e953ca21370316a93c5e3fa00', '700', '["100"]', 1799029401621);
INSERT INTO feature_setting (guild_id, feature, enabled, config, revision) VALUES ('100', 'general', 1, '{"logChannelId":"1586932541204463617","timeZone":"Europe/Sofia"}', 1);
INSERT INTO feature_setting (guild_id, feature, enabled, config, revision) VALUES ('100', 'clearing', 1, '{}', 1);
INSERT INTO log_entry (id, guild_id, kind, summary, details, created_at, posted_at, attempts, next_attempt_at) VALUES ('0my6nknrx8a34b4590b216550d8b7', '100', 'clear', 'A clear finished', '{"method":"in place","actor":"400","deleted":3,"undeletable":0,"threadsDeleted":0,"threadsKept":0,"replaced":0,"channels":1,"failed":0,"notCleared":0,"channel1":"200"}', 1798424601693, 1798424601711, 1, NULL);
PRAGMA user_version = 4;
