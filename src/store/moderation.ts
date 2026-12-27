import type { DatabaseSync } from 'node:sqlite';
import type { EntityId, GuildId, Millis, UserId } from '../core/index.ts';

export type ActionKind = 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban';
export type ActionState = 'due' | 'withdrawn' | 'requested' | 'applied' | 'failed' | 'uncertain';
export interface ActionRow {
  id: EntityId; guildId: GuildId; memberId: UserId; actorId: UserId | null; automatic: boolean; kind: ActionKind;
  reason: string; durationMs: number | null; state: ActionState; causedBy: EntityId | null; createdAt: Millis;
}
/** A record as it is now; `voidedBy` is null once that person's data was erased. */
export interface StoredAction extends ActionRow { voidedAt: Millis | null; voidedBy: UserId | null }

/** Only `moderation` uses these. */
export interface ModerationQueries {
  insert(action: ActionRow): void;
  /** Says what came of a request. */
  settle(id: EntityId, state: ActionState): void;
  /** Every one whose answer is not known yet, in every server, oldest first. */
  requested(): ActionRow[];
  /** Undefined when this server has no such record. */
  get(guild: GuildId, id: EntityId): StoredAction | undefined;
  /** Newest first: of one member or of everyone, and only those older than `before`. */
  list(guild: GuildId, filter: { member: UserId | null; before: string | null; limit: number }): StoredAction[];
  /** Voids a warning that is not voided yet, and says whether it did. */
  voidWarning(guild: GuildId, id: EntityId, at: Millis, by: UserId): boolean;
  /** How many of the member's warnings count. */
  activeWarnings(guild: GuildId, member: UserId): number;
}

export function moderationQueries(db: DatabaseSync): ModerationQueries {
  const columns = 'id, guild_id, member_id, actor_id, automatic, kind, reason, duration_ms, state, caused_by, created_at';
  const insert = db.prepare(`INSERT INTO moderation_action (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const settle = db.prepare('UPDATE moderation_action SET state = ? WHERE id = ?');
  const requested = db.prepare(`SELECT ${columns} FROM moderation_action WHERE state = 'requested' ORDER BY id`);
  const all = `${columns}, voided_at, voided_by`;
  const get = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND id = ?`);
  const ofAll = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`);
  const ofOne = db.prepare(`SELECT ${all} FROM moderation_action WHERE guild_id = ? AND member_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`);
  const voidOne = db.prepare("UPDATE moderation_action SET voided_at = ?, voided_by = ? WHERE guild_id = ? AND id = ? AND kind = 'warn' AND voided_at IS NULL");
  const active = db.prepare("SELECT count(*) AS n FROM moderation_action WHERE guild_id = ? AND member_id = ? AND kind = 'warn' AND state = 'applied' AND voided_at IS NULL");
  const action = (row: Record<string, unknown>): ActionRow => ({
    id: row.id as EntityId, guildId: row.guild_id as GuildId, memberId: row.member_id as UserId, actorId: row.actor_id as UserId | null,
    automatic: row.automatic === 1, kind: row.kind as ActionKind, reason: row.reason as string, durationMs: row.duration_ms as number | null,
    state: row.state as ActionState, causedBy: row.caused_by as EntityId | null, createdAt: row.created_at as Millis,
  });
  const stored = (row: Record<string, unknown>): StoredAction => ({ ...action(row), voidedAt: row.voided_at as Millis | null, voidedBy: row.voided_by as UserId | null });
  return {
    get: (guild, id) => {
      const row = get.get(guild, id);
      return row && stored(row);
    },
    list: (guild, { member, before, limit }) =>
      (member === null ? ofAll.all(guild, before, before, limit) : ofOne.all(guild, member, before, before, limit)).map(stored),
    voidWarning: (guild, id, at, by) => Number(voidOne.run(at, by, guild, id).changes) > 0,
    activeWarnings: (guild, member) => Number(active.get(guild, member)?.n),
    insert: (a) => {
      insert.run(a.id, a.guildId, a.memberId, a.actorId, a.automatic ? 1 : 0, a.kind, a.reason, a.durationMs, a.state, a.causedBy, a.createdAt);
    },
    settle: (id, state) => {
      settle.run(state, id);
    },
    requested: () => requested.all().map(action),
  };
}
