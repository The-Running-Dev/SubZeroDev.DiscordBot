import type { DatabaseSync } from 'node:sqlite';
import type { GuildId } from '../core/index.ts';

/** `config` is the settings document as JSON, which only the settings module reads. */
export interface SettingRow { enabled: boolean; config: string; revision: number }

export interface SettingQueries {
  /** Null until the first change. */
  get(guild: GuildId, feature: string): SettingRow | null;
  put(guild: GuildId, feature: string, row: SettingRow): void;
}

export function settingQueries(db: DatabaseSync): SettingQueries {
  const select = db.prepare('SELECT enabled, config, revision FROM feature_setting WHERE guild_id = ? AND feature = ?');
  const upsert = db.prepare(`INSERT INTO feature_setting (guild_id, feature, enabled, config, revision) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (guild_id, feature) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, revision = excluded.revision`);
  return {
    get(guild, feature) {
      const row = select.get(guild, feature);
      return row ? { enabled: row.enabled === 1, config: String(row.config), revision: Number(row.revision) } : null;
    },
    put(guild, feature, { enabled, config, revision }) {
      upsert.run(guild, feature, enabled ? 1 : 0, config, revision);
    },
  };
}
