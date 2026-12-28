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
  // A schedule has a due time exactly while nothing holds it.
  `CREATE TABLE schedule (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  max_age_ms INTEGER,
  keep_pinned INTEGER NOT NULL,
  repeat TEXT NOT NULL,
  anchor_at INTEGER NOT NULL,
  held_by_admin INTEGER NOT NULL DEFAULT 0 CHECK (held_by_admin IN (0,1)),
  held_feature_off INTEGER NOT NULL DEFAULT 0 CHECK (held_feature_off IN (0,1)),
  held_bot_removed INTEGER NOT NULL DEFAULT 0 CHECK (held_bot_removed IN (0,1)),
  next_due_at INTEGER,
  created_by TEXT,
  CHECK ((held_by_admin + held_feature_off + held_bot_removed = 0) = (next_due_at IS NOT NULL))
);
CREATE INDEX schedule_by_guild ON schedule(guild_id, id);
CREATE INDEX schedule_due ON schedule(next_due_at) WHERE next_due_at IS NOT NULL;
CREATE TABLE schedule_target (
  schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (schedule_id, channel_id)
);
ALTER TABLE clear ADD COLUMN schedule_id TEXT REFERENCES schedule(id) ON DELETE SET NULL;
CREATE INDEX clear_by_schedule ON clear(schedule_id, id) WHERE schedule_id IS NOT NULL;
`,
  // The channels a schedule on a category has known, so that one added later can be named the first time.
  `CREATE TABLE schedule_known (
  schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (schedule_id, channel_id)
);
`,
  // What was done to members, or asked to be done.
  `CREATE TABLE moderation_action (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  actor_id TEXT,
  automatic INTEGER NOT NULL CHECK (automatic IN (0,1)),
  kind TEXT NOT NULL CHECK (kind IN ('warn','timeout','untimeout','kick','ban','unban')),
  reason TEXT NOT NULL,
  duration_ms INTEGER,
  state TEXT NOT NULL CHECK (state IN ('due','withdrawn','requested','applied','failed','uncertain')),
  caused_by TEXT REFERENCES moderation_action(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  voided_at INTEGER,
  voided_by TEXT,
  CHECK (automatic = 0 OR actor_id IS NULL)
);
CREATE UNIQUE INDEX one_due_per_member ON moderation_action(guild_id, member_id) WHERE state = 'due';
CREATE INDEX action_by_member ON moderation_action(guild_id, member_id, id);
`,
  `CREATE TABLE pending_unban (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  action_id TEXT REFERENCES moderation_action(id) ON DELETE SET NULL,
  ban_ref TEXT NOT NULL, -- found in the ban's reason in Discord
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, member_id)
);
`,
  `CREATE TABLE self_role_message (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_id TEXT UNIQUE, -- null until it is posted
  text TEXT NOT NULL,
  style TEXT NOT NULL CHECK (style IN ('buttons','menu','reactions')),
  one_pick INTEGER NOT NULL,
  missing INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX self_role_by_guild ON self_role_message(guild_id);
CREATE TABLE self_role_option (
  self_role_id TEXT NOT NULL REFERENCES self_role_message(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  label TEXT NOT NULL,
  emoji TEXT,
  PRIMARY KEY (self_role_id, position),
  UNIQUE (self_role_id, role_id)
);
`,
  `CREATE TABLE member_xp (
  guild_id TEXT NOT NULL REFERENCES guild(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  xp INTEGER NOT NULL CHECK (xp >= 0),
  last_message_credit_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX xp_ranking ON member_xp(guild_id, xp DESC, user_id);
`,
];
